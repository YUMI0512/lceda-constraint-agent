"""Read the committed PCB examples with the existing CLI and compare archived evidence."""

import argparse
import json
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]
OUTPUTS = ROOT / 'outputs'
DOCS = ROOT / 'docs'
GRADER = OUTPUTS / 'grade-level2.js'
TUTOR = OUTPUTS / 'level2-tutor.py'
EVIDENCE = DOCS / 'dfm-evidence'
LEVEL2 = ('correct', 'j1-reversed', 'missing-led-a')
KEEPOUT = ('correct', 'component', 'trace', 'boundary')
DFM = ('correct', 'width', 'edge', 'compound', 'boundary')
CASES = {
    **{f'layout-level2-{key}': (OUTPUTS, EVIDENCE / 'level2/after', key) for key in LEVEL2},
    **{f'keepout-demo-{key}': (OUTPUTS / 'keepout-fixtures', EVIDENCE / 'keepout/after', key) for key in KEEPOUT},
    **{f'dfm-demo-{key}': (OUTPUTS / 'dfm-fixtures', EVIDENCE / 'boards', key) for key in DFM},
}
REQUIRED_HINTS = {
    'layout-level2-j1-reversed': (1, 3),
    'layout-level2-missing-led-a': (1, 3),
    'keepout-demo-component': (3,),
    'keepout-demo-trace': (3,),
    'dfm-demo-edge': (3,),
    'dfm-demo-compound': (3,),
}

PCB_SETUP = """
let drawing;
for (let attempt = 0; !drawing && attempt < 30; attempt++) {
    const project = await eda.dmt_Project.getCurrentProjectInfo();
    drawing = project?.data?.find(item => item.pcb?.uuid);
    if (!drawing) await new Promise(resolve =>
        eda.sys_Timer.setTimeoutTimer('delivery-doc-' + attempt, 400, resolve));
}
if (!drawing) throw new Error('无法读取工程图页');
const page = __CLI__.args.schematic ? drawing.schematic.page[0] : drawing.pcb;
const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
if (!tab || !(await eda.dmt_EditorControl.waitForDocumentReady(tab)) ||
    !(await eda.dmt_EditorControl.activateDocument(tab))) throw new Error('图页未就绪');
return await eda.dmt_SelectControl.getCurrentDocumentInfo();
"""
LINE_SNAPSHOT = """
return (await eda.pcb_PrimitiveLine.getAll()).map(line => ({
    id: line.getState_PrimitiveId(), net: line.getState_Net(), layer: line.getState_Layer(),
    x1: line.getState_StartX(), y1: line.getState_StartY(),
    x2: line.getState_EndX(), y2: line.getState_EndY(), width: line.getState_LineWidth()
}));
"""
TRACK_REPAIR = """
const {tracks, removeIds, rotate} = __CLI__.args;
if (removeIds.length && !(await eda.pcb_PrimitiveLine.delete(removeIds))) throw new Error('未能清理副本走线');
if (rotate) {
    const j1 = (await eda.pcb_PrimitiveComponent.getAll()).find(item => item.getState_Designator() === 'J1');
    await eda.pcb_PrimitiveComponent.modify(j1.getState_PrimitiveId(), {rotation:90});
}
for (const {net, layer, x1, y1, x2, y2, width} of tracks) {
    if (!(await eda.pcb_PrimitiveLine.create(net, layer, x1, y1, x2, y2, width))) throw new Error('未能补齐副本走线');
}
return {saved: await eda.pcb_Document.save()};
"""


def read(path):
    return json.loads(path.read_bytes())


def match(actual, archived, label, omit=()):
    if isinstance(actual, dict) and omit:
        actual = {key: value for key, value in actual.items() if key not in omit}
        archived = {key: value for key, value in archived.items() if key not in omit}
    if actual != archived:
        raise RuntimeError(f'{label} 与归档证据不一致，请查看本次原始返回。')


class Replay:
    def __init__(self, eda, evidence):
        self.eda = eda
        self.evidence = evidence

    def run(self, evidence, command):
        result = subprocess.run([str(arg) for arg in command], capture_output=True, timeout=200)
        file = self.evidence / (evidence + '.json')
        file.write_bytes(result.stdout)
        if result.returncode:
            (self.evidence / (evidence + '.stderr.txt')).write_bytes(result.stderr)
            raise RuntimeError(f'{evidence} 调用失败，请查看 {file.parent}。')
        return json.loads(result.stdout)

    def eda_call(self, evidence, *args):
        envelope = self.run(evidence, [self.eda, *args])
        if not envelope.get('ok'):
            raise RuntimeError(envelope.get('error', {}).get('message', 'EDA 调用失败。'))
        return envelope['value']

    @contextmanager
    def pcb(self, label, project, schematic=False):
        opened = self.eda_call(label + '.open', 'open', '--path', project.resolve(), '--headless', 'true')
        session = opened['sessionId']
        try:
            if Path(opened['path']).resolve() != project.resolve():
                raise RuntimeError('EDA 打开的路径与指定工程不同。')
            self.invoke(label + '.focus', session, PCB_SETUP, schematic=schematic)
            yield session
        finally:
            self.eda_call(label + '.close', 'session', 'close', '--session', session)

    def invoke(self, evidence, session, source, **args):
        with TemporaryDirectory(prefix='delivery-invoke-', dir=self.evidence) as temp:
            script = Path(temp) / 'invoke.js'
            script.write_text(source, encoding='utf-8')
            return self.eda_call(evidence, 'invoke', '--session', session, '--code-file', script,
                                 '--args', json.dumps(args), '--timeout', 45000)

    def grade(self, evidence, session, script=GRADER):
        return self.eda_call(evidence, 'invoke', '--session', session, '--code-file', script, '--timeout', 45000)

    def tutor(self, evidence, session, level=3):
        result = self.run(evidence, [sys.executable, '-X', 'utf8', TUTOR, '--eda', self.eda,
                                     '--session', session, '--level', level, '--json'])
        if (result.get('provider') != 'Codex CLI' or result.get('model') != 'gpt-6.2-sol'
                or not result.get('modelUsage', {}).get('output_tokens') or 'hintNote' in result):
            raise RuntimeError(f'{evidence} 未获得有效的真实模型输出。')
        return result

    def case(self, name, show_hints=False, repeat=False):
        _, archived, key = CASES[name]
        label = name + ('-reopened' if repeat else '')
        with self.pcb(label, project_path(name)) as session:
            grade = self.grade(label + '.grade', session)
            match(grade, read(archived / (key + '.grade.json'))['value'], label)
            levels = REQUIRED_HINTS.get(name, (3,) if show_hints else ())
            for level in levels:
                answer = self.tutor(f'{label}.tutor-{level}', session, level)
                baseline = archived_hint(name, level)
                if baseline.is_file():
                    match(answer, read(baseline), label, ('modelUsage',))
                elif answer['score'] != grade['total'] or answer['focus']['kind'] != 'passed':
                    raise RuntimeError(f'{label} 的助教评分或通过状态不一致。')
        print(f"{label}  {grade['total']}  与归档评分一致" + (f"  提示层数 {levels}" if levels else ""), flush=True)

    def snapshot(self, label, name):
        with self.pcb(label, project_path(name)) as session:
            return self.invoke(label + '.lines', session, LINE_SNAPSHOT)

    def repair(self, name):
        label = name + '.repair'
        with TemporaryDirectory(prefix='delivery-repair-', dir=self.evidence) as temp:
            project = copy_project(name, Path(temp))
            board = next((project.parent / 'pcb').glob('*.epcb2'))
            disk_before = board.read_bytes()
            with self.pcb(label, project) as session:
                before = self.grade(label + '.before.grade', session)
                before_hint = self.tutor(label + '.before.tutor', session)
                if name.startswith('layout-level2-'):
                    source_tracks = self.snapshot(label + '.reference', 'layout-level2-correct')
                    existing = self.invoke(label + '.test-lines', session, LINE_SNAPSHOT)
                    rotate = name.endswith('j1-reversed')
                    nets = {'VCC', 'LED_A', 'GND'} if rotate else {'LED_A'}
                    remove_ids = [row['id'] for row in existing if rotate and row['net'] in nets]
                    tracks = [row for row in source_tracks if row['net'] in nets]
                    if not rotate:
                        tracks = [row for row in tracks if not any(
                            all(row[key] == test[key] for key in ('net', 'layer', 'x1', 'y1', 'x2', 'y2', 'width'))
                            for test in existing
                        )]
                    result = self.invoke(label + '.save', session, TRACK_REPAIR,
                                         tracks=tracks, removeIds=remove_ids, rotate=rotate)
                else:
                    violation = next(row['violations'][0] for row in before['checks'] if row.get('violations'))
                    changes = {'startY': 365, 'endY': 365} if name.startswith('keepout') else {
                        'startY': 190, 'endY': 190, 'lineWidth': 14}
                    result = self.invoke(label + '.save', session, """
const {id, changes} = __CLI__.args;
if (!(await eda.pcb_PrimitiveLine.modify(id, changes))) throw new Error('未能移动副本走线');
return {saved: await eda.pcb_Document.save()};
""", id=violation['primitiveId'], changes=changes)
                after = self.grade(label + '.after.grade', session)
                after_hint = self.tutor(label + '.after.tutor', session)
                if not (result['saved'] and disk_before != board.read_bytes() and before['status'] == 'failed'
                        and after['status'] == 'passed' and before_hint['score'] == before['total']
                        and after_hint['score'] == after['total'] and '可以提交' in after_hint['hints'][-1]['text']):
                    raise RuntimeError(f'{label} 未通过同会话修正复检。')
            print(f"{label}  {before['total']} → {after['total']}  {after_hint['hints'][-1]['text']}", flush=True)

    def exceptions(self):
        for name, archived in (('keepout-demo-correct', EVIDENCE / 'keepout/after'),
                               ('dfm-demo-correct', EVIDENCE / 'boards')):
            with self.pcb(name + '.wrong-page', project_path(name), schematic=True) as session:
                value = self.grade(name + '.wrong-page.grade', session)
                match(value, read(archived / 'wrong-page.grade.json')['value'], name)
                pending(value)
        with TemporaryDirectory(prefix='delivery-pending-', dir=self.evidence) as temp:
            name = 'layout-level2-correct'
            temp = Path(temp)
            project = copy_project(name, temp)
            with self.pcb('incomplete', project) as session:
                incomplete = temp / 'grade-incomplete.js'
                source = GRADER.read_text(encoding='utf-8')
                target = 'drc = await eda.pcb_Drc.checkDetailed({includeGroups: true});'
                if source.count(target) != 1:
                    raise RuntimeError('无法定位 DRC 调用来模拟缺失分类。')
                incomplete.write_text(source.replace(target, target + '\n    drc.groups = [];'), encoding='utf-8')
                pending(self.grade('incomplete.simulated.grade', session, incomplete), 'DRC 分类结果不完整')
                self.invoke('template.changed', session, """
const item = (await eda.pcb_PrimitivePolyline.getAll(undefined, 11))[0];
const path = item.getState_Polygon().getSource();
path[4] += 10;
const outline = eda.pcb_MathPolygon.createPolygon(path);
if (!(await eda.pcb_PrimitivePolyline.modify(item.getState_PrimitiveId(), {polygon: outline}))) {
    throw new Error('未能修改副本板框');
}
return {saved: await eda.pcb_Document.save()};
""")
                pending(self.grade('template.changed.grade', session), '板框')
        print('错误图页、实物模板变更、模拟缺失 DRC 分类均返回待复检', flush=True)


def project_path(name):
    return CASES[name][0] / name / (name + '.eprj3')


def copy_project(name, directory):
    source = project_path(name)
    destination = directory / name
    shutil.copytree(source.parent, destination)
    return destination / source.name


def archived_hint(name, level):
    special = {
        'keepout-demo-component': DOCS / 'keepout-evidence/boards/component.tutor.json',
        'keepout-demo-trace': DOCS / 'keepout-evidence/boards/repair-before.tutor.json',
        'dfm-demo-edge': EVIDENCE / 'boards/edge.tutor.json',
        'dfm-demo-compound': EVIDENCE / 'boards/repair-before.tutor.json',
    }
    if name in special:
        return special[name]
    _, archive, key = CASES[name]
    return archive / f'{key}.tutor-{level}.json'


def pending(value, phrase=''):
    if value.get('status') != 'pending' or value.get('total') is not None or 'checks' in value or phrase not in value['reason']:
        raise RuntimeError(f'待复检结果不符合预期：{value}')


def main():
    parser = argparse.ArgumentParser(description='运行比赛交付样板并比对已提交的 CLI 证据。')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--case', choices=CASES, action='append')
    mode.add_argument('--all', action='store_true')
    mode.add_argument('--exceptions', action='store_true')
    parser.add_argument('--eda', default=shutil.which('lceda-pro') or r'D:\lceda-pro\lceda-pro.exe')
    args = parser.parse_args()
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
    evidence = ROOT / 'work/delivery-replay' / stamp
    evidence.mkdir(parents=True)
    print(f'本次原始 CLI 返回：{evidence}', flush=True)
    replay = Replay(args.eda, evidence)
    if args.exceptions:
        replay.exceptions()
        return
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda name: replay.case(name, show_hints=bool(args.case)),
                      CASES if args.all else args.case))
    if args.all:
        for name in ('keepout-demo-boundary', 'dfm-demo-boundary'):
            replay.case(name, repeat=True)
        for name in ('layout-level2-j1-reversed', 'layout-level2-missing-led-a',
                     'keepout-demo-trace', 'dfm-demo-compound'):
            replay.repair(name)
        replay.exceptions()
        for name in ('test_keepout_tutor.py', 'test_dfm_tutor.py'):
            replay.run(name, [sys.executable, '-B', '-X', 'utf8', ROOT / 'tests' / name])
        print('两项模板模拟回归通过', flush=True)


if __name__ == '__main__':
    main()
