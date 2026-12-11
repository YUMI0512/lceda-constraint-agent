import importlib.util
import json
import shutil
import subprocess
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime
from html import escape
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / 'static'
FIXTURES = ROOT / 'fixtures'
GRADER = ROOT / 'grade-level2.js'
MODULE = importlib.util.spec_from_file_location('level2_tutor', ROOT / 'level2-tutor.py')
tutor = importlib.util.module_from_spec(MODULE)
MODULE.loader.exec_module(tutor)

EXERCISES = {
    'j1': ('layout-level2-j1-reversed', 'J1 朝向练习'),
    'led': ('layout-level2-missing-led-a', 'LED_A 布线练习'),
}
STATIC_FILES = {
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/style.css': ('style.css', 'text/css; charset=utf-8'),
}


def render_home():
    level = tutor.level_for({'project': None})
    rules = [{'id': rule['id'], 'type': rule['type'],
              'label': rule.get('displayLabel', rule['label']), 'points': rule['points']}
             for rule in level['rules']]
    html = (STATIC / 'index.html').read_text(encoding='utf-8')
    return (html.replace('{{maximum}}', str(level['maximum']))
            .replace('{{rules}}', escape(json.dumps(rules, ensure_ascii=False), quote=True))
            .encode('utf-8'))


def readable_error(error):
    if isinstance(error, FileNotFoundError):
        return '找不到嘉立创 EDA 或 Codex CLI，请检查安装路径。'
    if isinstance(error, subprocess.TimeoutExpired):
        return '本次请求等待超时，请保存练习板后重试。'
    return str(error).splitlines()[0][:200] or '本次请求未完成，请重试。'


class Practice:
    def __init__(self, eda, codex, model, data_dir, headless):
        self.eda = eda
        self.codex = codex
        self.model = model
        self.data_dir = data_dir
        self.headless = headless
        self.lock = Lock()
        self.workers = ThreadPoolExecutor(max_workers=2)
        self.session = None
        self.state = {
            'revision': 0, 'phase': 'idle', 'board': None, 'score': None,
            'hints': None, 'message': None, 'checkedAt': None,
        }

    def snapshot(self):
        with self.lock:
            return deepcopy(self.state)

    def begin(self, phase, **updates):
        revision = self.state['revision'] + 1
        self.state.update(revision=revision, phase=phase, score=None, hints=None,
                          message=None, checkedAt=None, **updates)
        return revision

    def publish(self, revision, **updates):
        with self.lock:
            if revision != self.state['revision']:
                return False
            self.state.update(updates)
            return True

    def open(self, exercise):
        if not isinstance(exercise, str) or exercise not in EXERCISES:
            raise ValueError('请选择已有的练习板。')
        with self.lock:
            if self.state['phase'] in ('opening', 'scoring'):
                raise ValueError('请等本次 EDA 检查结束。')
            self.session = None
            revision = self.begin('opening', board=None)
            state = deepcopy(self.state)
        self.workers.submit(self.open_board, revision, exercise)
        return state

    def open_board(self, revision, exercise):
        name, label = EXERCISES[exercise]
        try:
            work_name = f'level2-{exercise}-{uuid4().hex[:8]}'
            folder = self.data_dir / work_name
            shutil.copytree(FIXTURES / name, folder)
            original = folder / f'{name}.eprj3'
            project = folder / f'{work_name}.eprj3'
            manifest = json.loads(original.read_text(encoding='utf-8-sig'))
            manifest['name'] = work_name
            original.rename(project)
            project.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            session = tutor.eda_cli(self.eda, 'open', '--path', project, '--headless', str(self.headless).lower())['sessionId']
        except (KeyError, OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            self.publish(revision, phase='error', message=readable_error(error))
            return
        with self.lock:
            if revision != self.state['revision']:
                return
            self.session = session
            self.state.update(phase='scoring', board={'id': exercise, 'label': label, 'name': work_name})
        self.check_board(revision, session)

    def refresh(self):
        with self.lock:
            if not self.session:
                raise ValueError('请先在嘉立创 EDA 打开练习板。')
            if self.state['phase'] in ('opening', 'scoring'):
                raise ValueError('EDA 正在检查，请稍候。')
            session = self.session
            revision = self.begin('scoring')
            state = deepcopy(self.state)
        self.workers.submit(self.check_board, revision, session)
        return state

    def check_board(self, revision, session):
        try:
            score = tutor.grade_now(self.eda, session, GRADER)
            if score.get('project') != self.snapshot()['board']['name']:
                raise RuntimeError('当前 EDA 会话没有打开这份练习板，请重新打开练习。')
            if score['status'] == 'pending':
                self.publish(revision, phase='error', score=score, message=score['reason'])
                return
            level_config = tutor.level_for(score)
            focus = tutor.focus_for(score, level_config)
        except (KeyError, OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            self.publish(revision, phase='error', message=readable_error(error))
            return
        checked_at = datetime.now().astimezone().isoformat(timespec='seconds')
        if not self.publish(revision, phase='guiding', score=score, checkedAt=checked_at):
            return
        try:
            hints, _usage = tutor.generate_hints(self.codex, score, focus, self.model, level_config)
            layers = [hints[key] for key in tutor.HINT_LABELS]
        except (KeyError, OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            self.publish(revision, phase='hint-error', message=readable_error(error))
            return
        self.publish(revision, phase='ready', hints=layers)


class Handler(BaseHTTPRequestHandler):
    def allowed_host(self):
        return self.headers.get('Host') in {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}

    def send(self, status, content_type, body):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, value):
        self.send(status, 'application/json; charset=utf-8', json.dumps(value, ensure_ascii=False).encode('utf-8'))

    def do_GET(self):
        if not self.allowed_host():
            self.send_json(HTTPStatus.FORBIDDEN, {'error': '请从本地地址访问。'})
            return
        if self.path == '/api/state':
            self.send_json(HTTPStatus.OK, self.server.practice.snapshot())
        elif self.path == '/':
            self.send(HTTPStatus.OK, 'text/html; charset=utf-8', render_home())
        elif self.path in STATIC_FILES:
            file, content_type = STATIC_FILES[self.path]
            self.send(HTTPStatus.OK, content_type, (STATIC / file).read_bytes())
        else:
            self.send_json(HTTPStatus.NOT_FOUND, {'error': '找不到该页面。'})

    def do_POST(self):
        origin = self.headers.get('Origin')
        if not self.allowed_host() or (origin and origin != f"http://{self.headers.get('Host')}"):
            self.send_json(HTTPStatus.FORBIDDEN, {'error': '请从本地练习页面操作。'})
            return
        if self.path not in ('/api/open', '/api/check'):
            self.send_json(HTTPStatus.NOT_FOUND, {'error': '找不到该操作。'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if self.headers.get_content_type() != 'application/json' or not 0 < length <= 1024:
                raise ValueError('请求格式无效。')
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError('请求格式无效。')
            state = self.server.practice.open(body.get('exercise')) if self.path == '/api/open' else self.server.practice.refresh()
        except (ValueError, UnicodeError) as error:
            self.send_json(HTTPStatus.BAD_REQUEST, {'error': readable_error(error)})
            return
        self.send_json(HTTPStatus.ACCEPTED, state)


def main():
    parser = ArgumentParser(description='嘉立创 EDA 第 2 关本地练习页')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--eda', default=shutil.which('lceda-pro') or str(tutor.LOCAL_EDA))
    parser.add_argument('--codex', default='codex')
    parser.add_argument('--model', default=tutor.DEFAULT_MODEL)
    parser.add_argument('--data-dir', type=Path, default=ROOT / 'practice-data')
    parser.add_argument('--headless-eda', action='store_true', help='测试时在后台打开 EDA 练习副本')
    args = parser.parse_args()
    practice = Practice(args.eda, args.codex, args.model, args.data_dir.resolve(), args.headless_eda)
    with ThreadingHTTPServer(('127.0.0.1', args.port), Handler) as server:
        server.practice = practice
        print(f'Local URL http://127.0.0.1:{server.server_port}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            practice.workers.shutdown(wait=False, cancel_futures=True)


if __name__ == '__main__':
    main()
