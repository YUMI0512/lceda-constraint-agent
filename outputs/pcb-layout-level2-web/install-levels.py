"""Bind the EDA invoke script to the adjacent levels directory."""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LEVELS = ROOT / 'levels'

if not any(LEVELS.glob('*.json')):
    raise SystemExit(f'找不到关卡配置目录里的 JSON 文件：{LEVELS}')

grader = ROOT / 'grade-level2.js'
locator = json.dumps(LEVELS.as_posix())
source, updated = re.subn(
    r'^const levelsDirectory = .*; // installed levels directory$',
    lambda _match: f'const levelsDirectory = {locator}; // installed levels directory',
    grader.read_text(encoding='utf-8'), count=1, flags=re.MULTILINE,
)
if updated != 1:
    raise SystemExit('评分脚本缺少配置目录标记。')
grader.write_text(source, encoding='utf-8', newline='\n')

# The full workspace also ships the original standalone CLI entry points.
if (ROOT.parent / 'read-j1.js').is_file():
    (ROOT.parent / grader.name).write_text(source, encoding='utf-8', newline='\n')
    tutor = ROOT / 'level2-tutor.py'
    (ROOT.parent / tutor.name).write_bytes(tutor.read_bytes())

print(f'配置目录已绑定到 {LEVELS}')
