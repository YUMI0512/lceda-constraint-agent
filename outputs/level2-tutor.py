import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

SCRIPT_DIR = Path(__file__).resolve().parent
LEVELS_DIR = SCRIPT_DIR / 'levels'
if not LEVELS_DIR.is_dir():
    LEVELS_DIR = SCRIPT_DIR / 'pcb-layout-level2-web' / 'levels'
LOCAL_EDA = Path(r'D:\lceda-pro\lceda-pro.exe')
DEFAULT_MODEL = 'gpt-6.2-sol'
HINT_LABELS = {'look': '看哪里', 'why': '为什么', 'how': '怎么改'}
FALLBACK_NOTE = '本次提示由模板兜底'
HINT_SCHEMA = {
    'type': 'object',
    'properties': {name: {'type': 'string'} for name in HINT_LABELS},
    'required': list(HINT_LABELS),
    'additionalProperties': False,
}

TUTOR_INSTRUCTIONS = '''直接按 JSON Schema 回答。
只使用下方当次检查证据和关卡说明。不要调用工具、打开文件或查询外部资料。不要修改工程或分数。
三层提示逐步揭示信息，每层最多两句。look 只告诉初学者在 PCB 上看哪个对象或网络，不给出改法。
why 解释这个实际问题与题目要求的关系。how 给出可以由学员自己执行的 EDA 操作及复检步骤。
优先解释 focus 指定的一项。位号、网络名和焊盘号原样引用。不要编造快捷键、菜单、角度、故障或未提供的读数。
当 focus.kind 为 passed，只给出通关提示。
'''


def run(command, timeout, **kwargs):
    result = subprocess.run(
        [str(arg) for arg in command], capture_output=True, encoding='utf-8',
        errors='replace', timeout=timeout, **kwargs,
    )
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(f'{Path(command[0]).name} 调用失败（{result.returncode}）\n{detail[-1200:]}')
    return result


def eda_cli(eda, *args, timeout=80):
    result = run([eda, *args], timeout)
    try:
        envelope = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError('嘉立创 EDA CLI 没有返回有效 JSON。') from error
    if not envelope.get('ok'):
        error = envelope.get('error') or {}
        raise RuntimeError(error.get('message', '嘉立创 EDA CLI 检查失败。'))
    return envelope['value']


def grade_now(eda, session, grade_script):
    return eda_cli(eda, 'invoke', '--session', session, '--code-file', grade_script, '--timeout', 45000)


def level_for(score):
    try:
        levels = [json.loads(path.read_text(encoding='utf-8-sig')) for path in sorted(LEVELS_DIR.glob('*.json'))]
        name = score['project'] or ''
        matches = [level for level in levels if any(project['name'] == name for project in level['projects'])
                   or (level.get('copyNamePattern') and re.search(level['copyNamePattern'], name))]
    except (ValueError, re.error) as error:
        raise RuntimeError('无法读取关卡配置。') from error
    if len(matches) > 1:
        raise RuntimeError('工程匹配了多份关卡配置。')
    if matches:
        return matches[0]
    default = next((level for level in levels if level.get('default')), None)
    if default is None:
        raise RuntimeError('找不到适用的关卡配置。')
    return default


def focus_for(score, level_config):
    if score['status'] == 'passed':
        return {'kind': 'passed', 'checksPassed': len(score['checks']), 'total': score['total']}
    failing = {item['id']: item for item in score['checks'] if not item['passed']}
    rule = min((rule for rule in level_config['rules'] if rule['id'] in failing),
               key=lambda rule: rule['hint']['priority'])
    row = failing[rule['id']]
    hint = rule['hint']
    kind = hint['kind']
    if kind == 'drc':
        violations = [item for item in score['edaDrc']['violations']
                      if item['errorType'] not in hint['excludedErrorTypes']]
        return {'kind': kind, 'violations': violations[:hint['maxViolations']]}
    if kind == 'position':
        return {'kind': kind, 'reference': rule['target'], 'anchorMil': row['anchorMil'],
                'requiredRegionMil': row['requiredRegionMil']}
    if kind == 'orientation':
        return {'kind': kind, 'reference': rule['target'], 'actualDegrees': row['rotation'],
                'requiredDegrees': row['expectedDegrees'], 'requiredOpening': rule['parameters']['requiredOpening']}
    if kind == 'network':
        network = next(item for item in row['networks'] if not item['connected'])
        return {'kind': kind, 'network': network['net'], 'expectedPads': network['endpoints'],
                'ratlines': [{'from': line['from'], 'to': line['to']} for line in network['openConnections']]}
    if kind in ('region_exclusion', 'min_trace_width', 'copper_to_board_edge'):
        item = row['violations'][0]
        keys = ('position', 'start', 'end') if kind == 'region_exclusion' else (
            ('start', 'end') if 'start' in item else ('position',)
        )
        points = [item[key]['canvasMil'] for key in keys if key in item]
        coordinates = ' → '.join(f"({point['x']:g}, {point['y']:g})" for point in points)
        focus = {'kind': kind, 'reference': item.get('reference', item['primitiveId']),
                 'primitiveType': item['primitiveType'], 'coordinates': coordinates}
        if kind == 'region_exclusion':
            return {**focus, 'region': row['region']}
        return {**focus, 'measuredMil': item['measuredMil'], 'thresholdMil': item['thresholdMil']}
    raise RuntimeError(f'不支持的助教提示类型：{kind}')


def validate_hints(hints, focus, exact_templates):
    if not isinstance(hints, dict) or set(hints) != set(HINT_LABELS) or any(
        not isinstance(text, str) or not text.strip() for text in hints.values()
    ):
        raise RuntimeError('模型没有返回完整的三层提示。')
    if exact_templates is not None and hints != exact_templates:
        raise RuntimeError('模型没有按关卡配置返回三层提示。')
    if focus['kind'] == 'orientation' and focus['reference'] not in hints['look']:
        raise RuntimeError(f"模型提示没有对应 {focus['reference']} 的朝向证据。")
    if focus['kind'] == 'network' and (focus['network'] not in hints['look'] or any(
        pad not in hints['how'] for pad in focus['expectedPads']
    )):
        raise RuntimeError('模型提示没有对应飞线网络和两个焊盘。')
    return hints


def generate_hints(codex, score, focus, model, level_config, display_level=3):
    tutor_config = level_config['tutor']
    template = tutor_config['templates'][focus['kind']]
    overrides = template.get('displayOverrides', {}).get(str(display_level), {})
    rendered = {key: overrides.get(key, template[key]).format_map(focus) for key in HINT_LABELS}
    verbatim = template.get('verbatim', False)
    instruction = ('请按原文逐字返回下方填写后的三层提示，包括标点。' if verbatim
                   else '请参考下方填写后的三层提示，结合当次证据说明。')
    evidence = {'focus': focus, 'failedChecks': [row for row in score['checks'] if not row['passed']],
                'templates': rendered}
    prompt = (tutor_config['role'] + '\n' + TUTOR_INSTRUCTIONS + instruction +
              '\n当次评分证据和关卡提示\n' + json.dumps(evidence, ensure_ascii=False))
    with TemporaryDirectory(prefix='level2-tutor-') as directory:
        folder = Path(directory)
        schema = folder / 'hints-schema.json'
        answer = folder / 'hints.json'
        schema.write_text(json.dumps(HINT_SCHEMA), encoding='utf-8')
        command = [codex, '-a', 'never', 'exec', '--json', '--ephemeral', '--skip-git-repo-check',
                   '--sandbox', 'read-only', '--disable', 'hooks', '--disable', 'shell_tool',
                   '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
                   '--cd', folder, '--color', 'never', '--model', model,
                   '--output-schema', schema, '--output-last-message', answer, prompt]
        result = run(command, 150, input='')
        usage = {}
        try:
            events = [json.loads(line) for line in result.stdout.splitlines() if line.lstrip().startswith('{')]
            completed = next((event for event in reversed(events) if event.get('type') == 'turn.completed'), None)
            if not completed or not any(event.get('item', {}).get('type') == 'agent_message' for event in events):
                raise RuntimeError('Codex CLI 没有返回完成的模型回复。')
            if isinstance(completed.get('usage'), dict):
                usage = completed['usage']
            hints = json.loads(answer.read_text(encoding='utf-8-sig'))
            return validate_hints(hints, focus, rendered if verbatim else None), usage
        except (OSError, ValueError, AttributeError, RuntimeError):
            return rendered, {**usage, 'hintNote': FALLBACK_NOTE}



def tutor(eda, session, grade_script, codex, model, level):
    score = grade_now(eda, session, grade_script)
    summary = {'project': score['project'], 'status': score['status'], 'score': score['total'], 'maximum': score['maximum']}
    if score['status'] == 'pending':
        return {**summary, 'reason': score['reason']}
    level_config = level_for(score)
    focus = focus_for(score, level_config)
    hints, usage = generate_hints(codex, score, focus, model, level_config, level)
    hint_note = usage.pop('hintNote', None)
    layers = [{'level': number, 'label': title, 'text': hints[key]}
              for number, (key, title) in enumerate(HINT_LABELS.items(), start=1) if number <= level]
    return {**summary, 'focus': focus, 'provider': 'Codex CLI', 'model': model, 'modelUsage': usage, 'hints': layers,
            **({'hintNote': hint_note} if hint_note else {})}


def main():
    parser = argparse.ArgumentParser(description='用实时 PCB 评分生成第 2 关的三层提示。')
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--project', type=Path, help='要重新打开的本地 .eprj3 工程')
    source.add_argument('--session', help='已经打开练习板的嘉立创 EDA 会话 ID')
    parser.add_argument('--level', type=int, choices=(1, 2, 3), default=3, help='显示到第几层，默认为 3')
    parser.add_argument('--json', action='store_true', help='输出 JSON')
    parser.add_argument('--eda', default=shutil.which('lceda-pro') or (str(LOCAL_EDA) if LOCAL_EDA.is_file() else 'lceda-pro'))
    parser.add_argument('--codex', default='codex', help='Codex CLI 可执行文件')
    parser.add_argument('--model', default=DEFAULT_MODEL, help='覆写助教默认模型')
    parser.add_argument('--grader', type=Path, default=SCRIPT_DIR / 'grade-level2.js', help='已有的 EDA 评分脚本')
    args = parser.parse_args()
    session = args.session
    try:
        grader = args.grader.resolve(strict=True)
        if args.project:
            project = args.project.resolve(strict=True)
            if project.suffix.lower() != '.eprj3' or not project.is_file():
                raise RuntimeError('请指定 .eprj3 工程文件。')
            session = eda_cli(args.eda, 'open', '--path', project, '--headless', 'true')['sessionId']
        try:
            result = tutor(args.eda, session, grader, args.codex, args.model, args.level)
        finally:
            if args.project and session:
                eda_cli(args.eda, 'session', 'close', '--session', session)
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f'{error}\n')
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif result['status'] == 'pending':
        print(f"待复检 · {result['reason']}")
    else:
        print(f"{result['project']}  {result['score']}/{result['maximum']}")
        for hint in result['hints']:
            print(f"{hint['level']}. {hint['label']} · {hint['text']}")
        if 'hintNote' in result:
            print(result['hintNote'])


if __name__ == '__main__':
    main()
