import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / 'outputs' / 'pcb-layout-level2-web'
BASELINE = ROOT / 'docs' / 'keepout-evidence' / 'level2' / 'before'
SPEC = importlib.util.spec_from_file_location('keepout_tutor_test', WEB / 'level2-tutor.py')
tutor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tutor)


def read_grade(fixture):
    return json.loads((BASELINE / f'{fixture}.grade.json').read_bytes())['value']


def simulated_run(make_reply):
    def respond(command, timeout, **kwargs):
        prompt = json.loads(command[-1].split('\n当次评分证据和关卡提示\n', 1)[1])
        reply = make_reply(prompt)
        Path(command[command.index('--output-last-message') + 1]).write_text(
            json.dumps(reply, ensure_ascii=False), encoding='utf-8')
        return SimpleNamespace(stdout='\n'.join(json.dumps(event) for event in (
            {'item': {'type': 'agent_message'}}, {'type': 'turn.completed', 'usage': {}},
        )))
    return respond


def invoke_tutor(score, model_reply):
    with patch.object(tutor, 'grade_now', return_value=score), patch.object(tutor, 'run', simulated_run(model_reply)):
        return tutor.tutor('test-eda', 'test-session', 'test-grader', 'test-codex', tutor.DEFAULT_MODEL, 3)


def main():
    original_runner = tutor.run
    invalid_reply = {'look': '缺少第二层和第三层的模拟回复。'}
    orientation = read_grade('j1-reversed')
    fallback = invoke_tutor(orientation, lambda _prompt: invalid_reply)
    assert fallback['score'] == 80 and fallback['hintNote'] == '本次提示由模板兜底'
    assert len(fallback['hints']) == 3 and '270°' in fallback['hints'][1]['text']
    off_template = {'look': '检查任意接口。', 'why': '方向有误。', 'how': '重新检查。'}
    assert invoke_tutor(orientation, lambda _prompt: off_template) == fallback

    config = json.loads((WEB / 'levels' / 'level2.json').read_bytes())
    orientation_rule = next(rule for rule in config['rules'] if rule['type'] == 'component_orientation')
    orientation_rule['target'] = 'P8'
    orientation_rule['parameters']['degrees'] = 45
    network_rule = next(rule for rule in config['rules'] if rule['type'] == 'network_connectivity')
    network_target = next(net for net in network_rule['target'] if net['net'] == 'LED_A')
    network_target.update(net='SENSE', endpoints=['U4.3', 'P8.2'])
    measured_angle = next(row for row in orientation['checks'] if row['id'] == orientation_rule['id'])
    measured_angle.update(expectedDegrees=45, rotation=135, rotationRaw=135)
    network = read_grade('missing-led-a')
    network_row = next(row for row in network['checks'] if row['id'] == network_rule['id'])
    opened = next(net for net in network_row['networks'] if not net['connected'])
    opened.update(net=network_target['net'], endpoints=network_target['endpoints'])
    opened['openConnections'][0].update(zip(('from', 'to'), network_target['endpoints']))
    network['openNetworks'] = [opened['net']]

    with TemporaryDirectory(prefix='keepout-template-test-') as temporary:
        config_path = Path(temporary) / 'level2.json'
        config_path.write_text(json.dumps(config, ensure_ascii=False), encoding='utf-8')
        with patch.object(tutor, 'LEVELS_DIR', config_path.parent):
            orientation_result = invoke_tutor(orientation, lambda prompt: prompt['templates'])
            network_result = invoke_tutor(network, lambda prompt: prompt['templates'])
    assert not config_path.exists() and tutor.run is original_runner
    orientation_text = ' '.join(hint['text'] for hint in orientation_result['hints'])
    network_text = ' '.join(hint['text'] for hint in network_result['hints'])
    assert all(value in orientation_text for value in ('P8', '135°', '45°'))
    assert all(value in network_text for value in ('SENSE', 'U4.3', 'P8.2'))
    assert not any(value in orientation_text + network_text for value in ('J1', '270°', 'R1.2', 'D1.1'))
    print(json.dumps({
        'simulatedModel': True, 'sourceGrade': 'level2/before',
        'invalidModelReply': invalid_reply, 'offTemplateReply': off_template, 'fallback': fallback,
        'changedTemplateInputs': {'orientation': orientation_result, 'network': network_result},
        'temporaryConfigRemoved': True, 'modelRunnerRestored': True,
    }, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
