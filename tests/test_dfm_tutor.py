import json

from test_keepout_tutor import ROOT, invoke_tutor


if __name__ == '__main__':
    evidence = ROOT / 'docs' / 'dfm-evidence' / 'boards'
    model_reply = {'look': '模拟的非模板回复。'}
    outputs = {}
    for name, rule, score, measured, threshold in (
        ('width', 'min_trace_width', 65, 6, 10),
        ('edge', 'copper_to_board_edge', 55, 13, 25),
    ):
        actual = json.loads((evidence / f'{name}.grade.json').read_bytes())['value']
        reply = invoke_tutor(actual, lambda _prompt: model_reply)
        assert reply['score'] == score and reply['focus']['kind'] == rule
        assert reply['hintNote'] == '本次提示由模板兜底'
        assert len(reply['hints']) == 3 and reply['focus']['reference'] in reply['hints'][0]['text']
        assert reply['focus']['coordinates'] in reply['hints'][0]['text']
        assert f'{measured} mil' in reply['hints'][1]['text'] and f'{threshold} mil' in reply['hints'][1]['text']
        outputs[name] = reply
    print(json.dumps({'simulatedModelReply': model_reply, 'nativeGradeSource': 'boards',
                      'templateFallbacks': outputs}, ensure_ascii=False, indent=2))
