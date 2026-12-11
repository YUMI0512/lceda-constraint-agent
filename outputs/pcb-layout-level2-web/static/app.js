const get = id => document.getElementById(id);
const scoreDefinitions = JSON.parse(get('scores').dataset.rules);
const hintLabels = ['看哪里', '为什么', '怎么改'];
const phaseOrder = { idle: 0, opening: 0, scoring: 1, guiding: 2, ready: 3, error: 3, 'hint-error': 3 };
let current = { revision: -1, phase: 'idle', board: null, score: null, hints: null };
let submitting = false;
let pollTimer;
let revealed = 0;
let expanded = new Set();

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

const scoreRows = scoreDefinitions.map((rule, index) => {
  const row = node('li', 'score-row');
  const mark = node('span', 'score-mark', '·');
  mark.setAttribute('aria-hidden', 'true');
  const copy = node('div', 'score-copy');
  const detail = node('span', 'score-detail');
  detail.hidden = true;
  copy.append(node('span', 'score-label', rule.label), detail);
  const points = node('span', 'score-points');
  points.id = `rule-points-${index}`;
  row.append(mark, copy, points);
  get('scores').append(row);
  return { rule, mark, detail, points };
});

const hintRows = hintLabels.map((label, index) => {
  const row = node('li', 'hint');
  const button = node('button', 'hint-button');
  button.type = 'button';
  const indicator = node('span', 'hint-state');
  const content = node('p', 'hint-text');
  content.id = `hint-text-${index}`;
  button.setAttribute('aria-controls', content.id);
  button.append(node('span', 'hint-index', String(index + 1)), node('span', '', label), indicator);
  button.addEventListener('click', () => {
    if (!current.hints || index > revealed) return;
    revealed = Math.max(revealed, index + 1);
    if (expanded.has(index)) expanded.delete(index);
    else expanded.add(index);
    renderHints();
  });
  row.append(button, content);
  get('hints').append(row);
  return { row, button, indicator, content };
});

function describe(check, type) {
  if (!check || check.passed) return '';
  if (type === 'component_orientation') return `当前 ${check.rotation}°，目标 ${check.expectedDegrees}°`;
  if (type === 'network_connectivity') {
    return check.networks.filter(net => !net.connected)
      .map(net => `${net.net} 未布通（${net.endpoints.join(' 到 ')}）`).join('、');
  }
  if (type === 'component_region') return '器件锚点在题目指定区域外';
  return '请在 EDA 的 DRC 面板查看违规连接或走线';
}

function renderScore() {
  const score = current.score;
  const valid = Number.isFinite(score?.total);
  get('total').textContent = valid ? score.total : '—';
  const state = get('grade-state');
  state.dataset.state = valid ? score.status : '';
  state.textContent = valid ? (score.status === 'passed' ? '已通关' : '待调整') :
    (current.phase === 'scoring' ? '检查中' : '待检查');
  const clock = current.checkedAt && new Date(current.checkedAt);
  get('score-note').textContent = clock
    ? `本次检查 ${clock.toLocaleTimeString('zh-CN', { hour12: false })}` : '五项都通过即可提交';
  if (score?.maximum != null) get('maximum').textContent = `/ ${score.maximum}`;
  scoreRows.forEach(({ rule, mark, points, detail }) => {
    const check = score?.checks?.find(item => item.id === rule.id);
    mark.dataset.state = check ? (check.passed ? 'pass' : 'fail') : '';
    mark.textContent = check ? (check.passed ? '✓' : '!') : '·';
    points.textContent = `${check?.points ?? '—'} / ${check?.maximum ?? rule.points}`;
    detail.textContent = describe(check, rule.type);
    detail.hidden = !detail.textContent;
  });
}

function renderHints() {
  const notes = {
    opening: '正在打开这份练习板…', scoring: '正在读取最新的 PCB 状态…',
    guiding: '分数已更新，正在生成当前提示…', ready: '按顺序展开，每层告诉你下一步怎么做',
    'hint-error': '分数已更新，提示生成失败。可重新检查再试。', error: '完成一次有效检查后即可查看提示。',
  };
  get('hints-note').textContent = notes[current.phase] || '根据当次检查，按需展开提示';
  hintRows.forEach(({ row, button, indicator, content }, index) => {
    const visible = Boolean(current.hints && expanded.has(index));
    button.disabled = !current.hints || index > revealed;
    button.setAttribute('aria-expanded', String(visible));
    row.dataset.expanded = String(visible);
    indicator.textContent = visible ? '收起' : !current.hints ? '待生成' : index > revealed ? '先看上一层' : '展开';
    content.textContent = visible ? current.hints[index] : '';
    content.hidden = !visible;
  });
}

function renderControls() {
  const waitingForEda = ['opening', 'scoring'].includes(current.phase);
  get('open').disabled = submitting || waitingForEda;
  get('exercise').disabled = submitting || waitingForEda;
  get('check').disabled = submitting || waitingForEda || !current.board;
  const connection = get('connection');
  connection.dataset.active = String(Boolean(current.board));
  connection.lastChild.textContent = current.board ? '已绑定 EDA 练习板' : '等待打开练习';
  const notes = {
    opening: '正在复制样板并打开嘉立创 EDA…', scoring: '正在用 EDA CLI 重新评分…',
    guiding: '已拿到本次分数。你可以继续改板，提示正在生成。',
  };
  const boardLabel = current.board?.label;
  get('action-note').textContent = notes[current.phase] || (boardLabel
    ? `当前是${boardLabel}。在嘉立创 EDA 修改并保存，再点「重新检查」。`
    : '打开练习后，在嘉立创 EDA 修改并保存，再点「重新检查」。');
  if (current.message) {
    get('action-error').textContent = current.message;
    get('action-error').hidden = false;
  }
}

function showError(message) {
  get('action-error').textContent = message;
  get('action-error').hidden = false;
}

function apply(state) {
  if (state.revision < current.revision ||
      (state.revision === current.revision && phaseOrder[state.phase] < phaseOrder[current.phase])) return;
  if (state.revision !== current.revision) {
    revealed = 0;
    expanded = new Set();
    get('action-error').hidden = true;
    if (state.board && current.revision === -1) get('exercise').value = state.board.id;
  }
  current = state;
  renderControls();
  renderScore();
  renderHints();
  clearTimeout(pollTimer);
  if (['opening', 'scoring', 'guiding'].includes(state.phase)) pollTimer = setTimeout(readState, 800);
}

async function readState() {
  try {
    const response = await fetch('/api/state');
    if (!response.ok) throw new Error('暂时无法连接本地练习服务。');
    apply(await response.json());
  } catch (error) {
    showError(error.message);
    pollTimer = setTimeout(readState, 2000);
  }
}

async function submit(path, body) {
  if (submitting) return;
  submitting = true;
  get('action-error').hidden = true;
  renderControls();
  try {
    const response = await fetch(`/api/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const state = await response.json();
    if (!response.ok) throw new Error(state.error || '请求未完成，请重试。');
    apply(state);
  } catch (error) {
    showError(error.message);
  } finally {
    submitting = false;
    renderControls();
  }
}

function drawBoard() {
  const canvas = get('board');
  const context = canvas.getContext('2d');
  const scale = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = 460 * scale;
  canvas.height = 240 * scale;
  context.scale(scale, scale);
  function box(x, y, width, height, radius, fill, border) {
    context.beginPath();
    context.roundRect(x, y, width, height, radius);
    if (fill) { context.fillStyle = fill; context.fill(); }
    if (border) { context.strokeStyle = border; context.stroke(); }
  }
  function label(text, x, y, color, font) {
    context.fillStyle = color;
    context.font = font;
    context.fillText(text, x, y);
  }
  context.fillStyle = '#11342b';
  context.fillRect(0, 0, 460, 240);
  for (let x = 12; x < 460; x += 12) {
    for (let y = 12; y < 240; y += 12) {
      context.fillStyle = '#326253';
      context.fillRect(x, y, 1, 1);
    }
  }
  context.lineWidth = 1.3;
  box(79, 27, 326, 178, 9, '#18513f', '#7eb99b');
  box(88, 36, 308, 160, 6, null, '#39715b');
  for (const [x, y] of [[101, 49], [383, 49], [101, 183], [383, 183]]) {
    context.beginPath();
    context.arc(x, y, 4, 0, 2 * Math.PI);
    context.fillStyle = '#102e26';
    context.fill();
    context.strokeStyle = '#98b8a6';
    context.stroke();
  }
  context.setLineDash([4, 4]);
  box(96, 68, 87, 86, 7, '#21674f', '#b4eac7');
  box(303, 75, 76, 72, 7, '#23604e', '#b4eac7');
  context.setLineDash([]);
  box(106, 87, 65, 42, 4, '#e3ead7', '#f2f5da');
  box(104, 94, 13, 28, 2, '#154032');
  for (const y of [98, 117]) box(145, y - 3, 12, 6, 2, '#be9654');
  box(218, 100, 27, 15, 3, '#1f3a31', '#bbceaa');
  for (const x of [214, 241]) box(x, 101, 7, 13, 2, '#be9654');
  box(325, 95, 30, 23, 5, '#d3efb3', '#e1fbcb');
  box(333, 99, 14, 15, 3, '#86bf70');
  context.beginPath();
  context.moveTo(40, 106); context.lineTo(96, 106);
  context.moveTo(88, 100); context.lineTo(96, 106); context.lineTo(88, 112);
  context.strokeStyle = '#c7efb7';
  context.lineWidth = 2;
  context.stroke();
  label('插入方向', 20, 133, '#c4e5d0', '13px Microsoft YaHei UI');
  label('J1', 128, 147, '#f0fae8', 'bold 14px Consolas');
  label('R1', 222, 133, '#d1e7ca', 'bold 13px Consolas');
  label('D1', 331, 139, '#f0fae8', 'bold 14px Consolas');
  label('左侧指定区', 105, 170, '#c4e5d0', '13px Microsoft YaHei UI');
  label('右侧可视区', 306, 165, '#c4e5d0', '13px Microsoft YaHei UI');
}

get('open').addEventListener('click', () => submit('open', { exercise: get('exercise').value }));
get('check').addEventListener('click', () => submit('check', {}));
drawBoard();
renderScore();
renderHints();
readState();
