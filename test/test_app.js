/**
 * test_app.js - js/app.js 主控回归测试
 *
 * app.js 是 795 行 DOM 闭包、没有任何导出，直接跑不了。本测试用最小 DOM stub
 * （元素 / 事件 / 定时器 / Worker / 棋盘 / 语音状态机）在 vm 沙箱里加载**真实的**
 * js/app.js，配合真实的 js/xiangqi.js 与 js/notation.js，驱动对局与语音流程。
 *
 * 覆盖的 6 个历史缺陷：
 *   D1 结束对局停不下 AI（机机对战在菜单背后无限自对弈）
 *   D2 语音取消候选后棋盘高亮不还原
 *   D3 命令词用子串匹配，把"好，炮二平五"整句吞掉
 *   D4 空格/回车全局 preventDefault，键盘无法激活按钮
 *   D5 关闭语音后迟到的识别结果复活确认卡片
 *   D6 丢弃 worker 聚合统计、不校验搜索代次、不处理 nobestmove
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const APP_PATH = path.join(ROOT, 'js/app.js');
const INDEX_PATH = path.join(ROOT, 'index.html');

// ---------------- 最小 DOM stub ----------------

function matchesSimple(node, sel) {
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  if (sel.startsWith('.')) return node._classes.has(sel.slice(1));
  const attr = /^\[([a-zA-Z-]+)="([^"]*)"\]$/.exec(sel);
  if (attr) return node._attrs[attr[1]] === attr[2];
  return node.tagName === sel.toUpperCase();
}

function makeEl(tag, id, onCreate) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    children: [],
    parentNode: null,
    style: {},
    dataset: {},
    disabled: false,
    innerText: '',
    textContent: '',
    scrollTop: 0,
    scrollHeight: 0,
    _classes: new Set(),
    _attrs: {},
    _handlers: {},
    _blurred: 0,
    _innerHTML: '',
    _onCreate: onCreate || null
  };

  el.classList = {
    add(...names) { names.forEach(n => el._classes.add(n)); },
    remove(...names) { names.forEach(n => el._classes.delete(n)); },
    toggle(name, force) {
      const shouldAdd = (force === undefined) ? !el._classes.has(name) : !!force;
      if (shouldAdd) el._classes.add(name); else el._classes.delete(name);
      return shouldAdd;
    },
    contains(name) { return el._classes.has(name); }
  };

  el.addEventListener = (type, fn) => { (el._handlers[type] = el._handlers[type] || []).push(fn); };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.removeChild = (child) => {
    const i = el.children.indexOf(child);
    if (i >= 0) el.children.splice(i, 1);
    child.parentNode = null;
    return child;
  };
  el.remove = () => { if (el.parentNode) el.parentNode.removeChild(el); };
  el.setAttribute = (k, v) => { el._attrs[k] = String(v); };
  el.getAttribute = (k) => (k in el._attrs ? el._attrs[k] : null);
  el.removeAttribute = (k) => { delete el._attrs[k]; };
  el.blur = () => { el._blurred += 1; };
  el.querySelectorAll = (sel) => el.children.filter(c => c.tagName === sel.trim().toUpperCase());
  el.closest = (selectorList) => {
    const sels = String(selectorList).split(',').map(s => s.trim());
    let node = el;
    while (node) {
      if (sels.some(s => matchesSimple(node, s))) return node;
      node = node.parentNode;
    }
    return null;
  };

  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(value) {
      el._innerHTML = String(value);
      el.children = [];
      // 只支持 clearAiStatsTable() 用到的空行占位：<tr id="ai-stats-empty">
      const m = /<tr id="([^"]+)"/.exec(el._innerHTML);
      if (m) el.appendChild(makeEl('tr', m[1], el._onCreate));
    }
  });

  if (onCreate) onCreate(el);
  return el;
}

// 可控定时器：让"机机对战 500ms 后继续"这类调度可断言
function makeTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + (ms || 0) }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + (ms || 0), every: ms || 0 }); return id; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (let pass = 0; pass < 20; pass++) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now);
        if (due.length === 0) break;
        for (const [id, t] of due) {
          if (!timers.has(id)) continue;
          if (t.every) t.at = now + t.every; else timers.delete(id);
          t.fn();
        }
      }
    },
    pending() { return timers.size; }
  };
}

// 语音状态机替身：真实 asr.js 需要浏览器音频管线，这里只记录调用并可手动投递识别结果
function makeFakeChessVoice(state) {
  function FakeChessVoice(options) {
    this.options = options || {};
    this.mode = 'off';
    this.enabled = false;
    this.failureCount = 0;
    this.calls = [];
    state.voices.push(this);
  }
  FakeChessVoice.prototype.isSupported = function () { return true; };
  FakeChessVoice.prototype.startAuto = function () {
    this.calls.push('startAuto');
    const self = this;
    this._stopped = false;
    const finish = function () {
      // 校准期间若已被 stopAuto 关闭，真实 asr.js 会静默结束（代次已变），不再 armTurn
      if (self._stopped) return;
      self.enabled = true;
      self.mode = 'rest';
    };
    if (state.hangStartAuto) {
      // 模拟麦克风校准中：startAuto 一直挂起，直到测试显式放行
      return new Promise(function (resolve) {
        self.releaseStartAuto = function () { finish(); resolve(); };
      });
    }
    finish();
    return Promise.resolve();
  };
  FakeChessVoice.prototype.armTurn = function () { this.calls.push('armTurn'); this.mode = 'rest'; };
  FakeChessVoice.prototype.openNow = function (ms) { this.calls.push('openNow:' + ms); this.mode = 'listening'; };
  FakeChessVoice.prototype.enterConfirm = function () { this.calls.push('enterConfirm'); this.mode = 'confirm'; };
  FakeChessVoice.prototype.cancelConfirm = function () { this.calls.push('cancelConfirm'); this.mode = 'rest'; };
  FakeChessVoice.prototype.acceptConfirmed = function () { this.calls.push('acceptConfirmed'); this.mode = 'rest'; };
  FakeChessVoice.prototype.noteFailure = function () { this.calls.push('noteFailure'); this.failureCount += 1; };
  FakeChessVoice.prototype.resetFailures = function () { this.calls.push('resetFailures'); this.failureCount = 0; };
  FakeChessVoice.prototype.pause = function () { this.calls.push('pause'); this.mode = 'rest'; };
  FakeChessVoice.prototype.resume = function () { this.calls.push('resume'); };
  FakeChessVoice.prototype.stopAuto = function () {
    this.calls.push('stopAuto');
    this._stopped = true;
    this.enabled = false;
    this.mode = 'off';
  };
  FakeChessVoice.TURN = { restMs: 3000, listenMs: 10000, confirmMs: 8000, tickMs: 200, maxFailures: 3 };
  FakeChessVoice.VAD = {};
  // 模拟真实 asr.js：一句结束后 mode 先落回 'rest'，再回调主控
  FakeChessVoice.prototype.emitResult = function (text) { this.mode = 'rest'; this.options.onResult(text); };
  FakeChessVoice.prototype.emitCommand = function (text) { this.mode = 'rest'; this.options.onCommand(text); };
  return FakeChessVoice;
}

// 棋盘替身：只记录 render 的参数（用于断言高亮是否还原）
function makeFakeBoard(state) {
  function FakeBoard(containerId, options) {
    this.containerId = containerId;
    this.options = options || {};
    this.renders = [];
    state.boards.push(this);
  }
  FakeBoard.prototype.render = function (game, lastMove) {
    this.renders.push({
      fen: game.fen(),
      lastMove: (lastMove === undefined) ? undefined : (lastMove ? { from: lastMove.from, to: lastMove.to } : null)
    });
  };
  return FakeBoard;
}

function makeWorkerClass(state) {
  return function Worker(script) {
    this.script = script;
    this.posted = [];
    this.onmessage = null;
    this.postMessage = (msg) => { this.posted.push(msg); };
    state.workers.push(this);
  };
}

// ---------------- 加载被测 app.js ----------------

function loadApp(options) {
  options = options || {};
  const state = { workers: [], voices: [], boards: [], hangStartAuto: !!options.startAutoHangs };
  const timers = makeTimers();
  const els = {};
  const onCreate = (el) => { if (el.id) els[el.id] = el; };

  // 页面里真实存在的元素（从 index.html 抽取标签名 / id / 初始 class），
  // 未知 id 返回 null —— 与真实页面一致。初始 class 必须还原，
  // 否则 voice-confirm-card / game-summary 这类"默认隐藏"的元素会被误判为可见。
  const html = fs.readFileSync(INDEX_PATH, 'utf8');
  const tagRe = /<([a-zA-Z0-9]+)\b([^>]*)>/g;
  let tagMatch;
  while ((tagMatch = tagRe.exec(html)) !== null) {
    const attrs = tagMatch[2];
    const idMatch = /id="([^"]+)"/.exec(attrs);
    if (!idMatch) continue;
    const el = makeEl(tagMatch[1], idMatch[1], onCreate);
    const classMatch = /class="([^"]+)"/.exec(attrs);
    if (classMatch) classMatch[1].split(/\s+/).filter(Boolean).forEach(c => el._classes.add(c));
  }
  // index.html 里 <tr id="ai-stats-empty"> 是 tbody 的子节点
  if (els['ai-stats-body'] && els['ai-stats-empty']) {
    els['ai-stats-body'].appendChild(els['ai-stats-empty']);
  }

  const docHandlers = {};
  const document = {
    getElementById(id) { return Object.prototype.hasOwnProperty.call(els, id) ? els[id] : null; },
    createElement(tag) { return makeEl(tag, '', null); },
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    _fire(type, ev) { (docHandlers[type] || []).forEach(fn => fn(ev)); }
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Date, Math, JSON, Number, String, Array, Object, Promise, Error,
    Worker: options.workerThrows
      ? function () { throw new Error('Worker 被拦截'); }
      : makeWorkerClass(state),
    ChessVoice: makeFakeChessVoice(state),
    XiangqiBoard: makeFakeBoard(state)
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // 真实规则层与记谱解析器（被测逻辑依赖它们）
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/xiangqi.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/notation.js'), 'utf8'), sandbox);
  // 被测文件
  vm.runInContext(fs.readFileSync(APP_PATH, 'utf8'), sandbox);

  document._fire('DOMContentLoaded', {});

  const app = {
    sandbox, els, document, timers, state,
    el(id) { return els[id]; },
    start(mode, side) { sandbox.onGameStart(mode, side); },
    async click(id, detail) {
      const el = els[id];
      const handlers = el._handlers.click || [];
      for (const fn of handlers) {
        await fn({ detail: (detail === undefined) ? 1 : detail, currentTarget: el, target: el, preventDefault() {} });
      }
    },
    key(key, target) {
      const ev = {
        key,
        target: target || els['board-container'],
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; }
      };
      document._fire('keydown', ev);
      return ev;
    },
    worker() { return state.workers[0]; },
    voice() { return state.voices[state.voices.length - 1]; },
    board() { return state.boards[state.boards.length - 1]; },
    searches() {
      const w = state.workers[0];
      return w ? w.posted.filter(m => m.type === 'SEARCH') : [];
    },
    // 投递任意 worker → 主线程消息
    deliver(msg) { state.workers[0].onmessage({ data: msg }); },
    // 触发 worker 脚本加载失败（Worker 构造函数不抛错，失败是通过 onerror 事件通知的）
    fireWorkerError(message) {
      const w = state.workers[0];
      if (!w || typeof w.onerror !== 'function') throw new Error('app.js 未设置 worker.onerror');
      w.onerror({ message: message || 'script load failed' });
    },
    lastRender() { const b = app.board(); return b.renders[b.renders.length - 1]; },
    renderCount() { return app.board().renders.length; },
    deliverInfo(info, id) { state.workers[0].onmessage({ data: { type: 'INFO', info, id } }); },
    deliverBestMove(move, info, id) { state.workers[0].onmessage({ data: { type: 'BEST_MOVE', move, info, id } }); },
    rows() { return els['ai-stats-body'].children.filter(c => c.tagName === 'TR' && c.id !== 'ai-stats-empty'); },
    cells(row) { return row.children.map(c => c.textContent); },
    status() { return els['ai-current'].innerText; },
    summaryVisible() { return !els['game-summary']._classes.has('hide'); },
    summaryText() { return els['game-summary-text'].innerText; },
    cardVisible() { return !els['voice-confirm-card']._classes.has('hide'); },
    overlayVisible() { return !els['voice-overlay']._classes.has('hide'); },
    overlayState() { return els['voice-overlay'].getAttribute('data-state'); },
    voiceBtnOn() { return els['voicebtn']._classes.has('voice-on'); },
    history() { return sandbox.gameInstance.history.length; }
  };
  return app;
}

// ---------------- 测试运行器 ----------------

console.log('== 单元测试开始: js/app.js 主控回归测试 ==');

let passedTests = 0;
let totalTests = 0;
const pending = [];

function runTest(name, fn) {
  totalTests++;
  pending.push({ name, fn });
}

const AGG = { depth: 9, nodes: 5200, nps: 24761, time: 210, score: 20 };

// ======================= D1 结束对局停不下 AI =======================

runTest('D1 结束对局后 AI 不再落子、不再发起搜索', async () => {
  const app = loadApp();
  app.start('eve', 'r');
  assert.strictEqual(app.searches().length, 1, '开局应发起 1 次搜索');

  app.deliverBestMove('b2e2', AGG, 1);
  app.timers.advance(600);
  assert.strictEqual(app.searches().length, 2, '机机对战应继续下一轮搜索');

  await app.click('stopbtn');
  const renders = app.renderCount();

  app.deliverBestMove('h9g7', AGG, 2);   // 结束后迟到的结果
  assert.strictEqual(app.renderCount(), renders, '结束后不得再落子渲染');
  assert.strictEqual(app.rows().length, 0, '结束后不得再写统计表');

  app.timers.advance(5000);
  assert.strictEqual(app.searches().length, 2, '结束后不得再发起搜索');
});

runTest('D1 结束后新开一局可以恢复搜索（对照）', async () => {
  const app = loadApp();
  app.start('eve', 'r');
  await app.click('stopbtn');
  const before = app.searches().length;
  app.start('eve', 'r');
  assert.strictEqual(app.searches().length, before + 1, '新对局应能正常发起搜索');
});

runTest('D1 结束后玩家不能再落子', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('stopbtn');
  const board = app.board();
  board.options.onMove(64, 67);   // 模拟点击走 炮二平五
  assert.strictEqual(app.history(), 0, '结束后人类落子应被拒绝');
});

// ======================= D2 取消候选后棋盘高亮不还原 =======================

runTest('D2 说"不对"取消候选后棋盘高亮必须还原', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  const v = app.voice();

  v.emitResult('炮二平五');
  assert.strictEqual(app.cardVisible(), true, '应进入确认态');
  assert.deepStrictEqual(app.lastRender().lastMove, { from: 64, to: 67 }, '候选应在棋盘高亮');

  v.emitCommand('不对');
  assert.strictEqual(app.cardVisible(), false, '确认卡片应隐藏');
  assert.strictEqual(app.lastRender().lastMove, null, '取消后棋盘高亮必须还原');
});

runTest('D2 点"不对"按钮取消候选后棋盘高亮必须还原（对照）', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  app.voice().emitResult('炮二平五');
  await app.click('voice-reject');
  assert.strictEqual(app.lastRender().lastMove, null, '按钮取消后棋盘高亮必须还原');
});

runTest('D2 关闭语音时若存在候选，棋盘高亮必须还原', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  app.voice().emitResult('炮二平五');
  assert.deepStrictEqual(app.lastRender().lastMove, { from: 64, to: 67 });

  await app.click('voicebtn');   // 关闭语音
  assert.strictEqual(app.lastRender().lastMove, null, '关闭语音后棋盘高亮必须还原');
});

// ======================= D3 命令词吞掉棋步 =======================

runTest('D3 聆听态说"好，炮二平五"应作为棋步进确认态', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  const v = app.voice();

  v.emitResult('好，炮二平五');
  assert.strictEqual(app.cardVisible(), true, '带语气词的棋步不得被命令词吞掉');
  assert.ok(v.calls.indexOf('enterConfirm') >= 0, '应进入确认态');
});

runTest('D3 聆听态说"走炮二平五"应作为棋步进确认态', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  app.voice().emitResult('走炮二平五');
  assert.strictEqual(app.cardVisible(), true, '前缀命令词不得吞掉棋步');
});

runTest('D3 说"不是炮二平五"仍应解析出候选（由确认态兜底）', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  app.voice().emitResult('不是炮二平五');
  assert.strictEqual(app.cardVisible(), true, '不应因"不"子串被判为取消而丢弃棋步');
});

runTest('D3 确认态说"走"应确认落子', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  const v = app.voice();

  v.emitResult('炮二平五');
  v.emitCommand('走');
  assert.strictEqual(app.cardVisible(), false, '确认后卡片应隐藏');
  assert.strictEqual(app.history(), 1, '应真正落子');
  assert.strictEqual(app.searches().length, 1, '落子后应触发 AI 思考');
});

runTest('D3 确认态说"不对"应取消且不落子', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  const v = app.voice();

  v.emitResult('炮二平五');
  v.emitCommand('不对');
  assert.strictEqual(app.cardVisible(), false);
  assert.strictEqual(app.history(), 0, '取消不得落子');
});

// ======================= D4 空格/回车吞掉键盘 =======================

runTest('D4 焦点在按钮上时按空格不得被吞', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');

  const ev = app.key(' ', app.el('pausebtn'));
  assert.strictEqual(ev.defaultPrevented, false, '焦点在按钮上时不得 preventDefault（否则键盘无法激活按钮）');
});

runTest('D4 焦点不在控件上时空格仍应拦截并立即开窗（对照）', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');

  const ev = app.key(' ', app.el('board-container'));
  assert.strictEqual(ev.defaultPrevented, true, '非控件焦点下应拦截空格（避免页面滚动）');
  assert.ok(app.voice().calls.indexOf('openNow:10000') >= 0, '空格应立即开启收音窗口');
});

runTest('D4 鼠标点击控制按钮后应让出焦点', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('pausebtn', 1);   // detail=1 表示鼠标点击
  assert.ok(app.el('pausebtn')._blurred > 0, '鼠标点击后应 blur，否则焦点留在按钮上会吃掉空格热键');
});

runTest('D4 键盘激活按钮时不得让出焦点', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('pausebtn', 0);   // detail=0 表示键盘激活
  assert.strictEqual(app.el('pausebtn')._blurred, 0, '键盘激活后应保留焦点，不破坏键盘可达性');
});

// ======================= D5 迟到识别结果复活 UI =======================

runTest('D5 关闭语音后迟到的识别结果不得复活确认卡片', async () => {
  const app = loadApp();
  app.start('pve', 'r');
  await app.click('voicebtn');
  const v = app.voice();

  await app.click('voicebtn');   // 关闭语音
  v.emitResult('炮二平五');      // 迟到的识别结果

  assert.strictEqual(app.cardVisible(), false, '关闭语音后不得再出现确认卡片');
  assert.ok(v.calls.indexOf('enterConfirm') < 0, '关闭语音后不得再进入确认态');
});

// ======================= D6 聚合统计 / 搜索代次 / nobestmove =======================

runTest('D6 落子行应使用 worker 聚合统计（收尾 info 行缺字段时不丢分数）', async () => {
  const app = loadApp();
  app.start('pve', 'b');

  app.deliverInfo({ depth: 9, score: 20, time: 200, nodes: 5000 }, 1);
  app.deliverInfo({ time: 210, nodes: 5200 }, 1);        // 收尾行缺 depth/score
  app.deliverBestMove('b2e2', AGG, 1);

  const rows = app.rows();
  assert.strictEqual(rows.length, 1, '应追加 1 行');
  const cells = app.cells(rows[0]);
  assert.strictEqual(cells[7], '+20', '分数应来自聚合统计，而不是最后一条 info 行');
  assert.strictEqual(cells[4], '5,200', '节点数应来自聚合统计');
});

runTest('D6 过期搜索代次的结果必须被丢弃', async () => {
  const app = loadApp();
  app.start('pve', 'b');          // 搜索 #1
  await app.click('pausebtn');
  await app.click('pausebtn');    // 继续 → 搜索 #2

  const searches = app.searches();
  assert.strictEqual(searches.length, 2, '暂停后继续应重新发起搜索');
  assert.strictEqual(searches[0].id, 1, '每次搜索应带递增代次 id');
  assert.strictEqual(searches[1].id, 2);

  const renders = app.renderCount();
  app.deliverBestMove('b2e2', AGG, 1);   // 过期代次
  assert.strictEqual(app.renderCount(), renders, '过期结果不得落子');
  assert.strictEqual(app.rows().length, 0, '过期结果不得写统计表');

  app.deliverBestMove('b2e2', AGG, 2);   // 当前代次
  assert.strictEqual(app.renderCount(), renders + 1, '当前代次结果应正常落子');
});

runTest('D6 引擎 nobestmove（move=null）应判和棋并停止', async () => {
  const app = loadApp();
  app.start('pve', 'b');

  app.deliverBestMove(null, { depth: '-', nodes: '-', nps: '-', time: '-', score: null }, 1);

  assert.strictEqual(app.summaryVisible(), true, '无着可走时应结束对局');
  assert.ok(/和棋/.test(app.summaryText()), `应判和棋，实际: ${app.summaryText()}`);
  app.timers.advance(5000);
  assert.strictEqual(app.searches().length, 1, '和棋后不得再发起搜索');
});

// ======================= D7 引擎加载失败静默卡住 =======================

runTest('D7 worker 脚本加载失败（onerror）必须给出可见提示', async () => {
  const app = loadApp();
  app.fireWorkerError('Failed to load worker script');
  assert.ok(/引擎/.test(app.status()), `状态栏应提示引擎问题，实际: ${app.status()}`);
  assert.ok(/失败/.test(app.status()), `应明确说明失败，实际: ${app.status()}`);
});

runTest('D7 引擎不可用时不得再发起搜索、不得静默卡住', async () => {
  const app = loadApp();
  app.fireWorkerError('Failed to load worker script');
  app.start('pve', 'b');   // 电脑先走，必须靠引擎
  assert.strictEqual(app.searches().length, 0, '引擎不可用时不应发起搜索');
  assert.ok(/引擎/.test(app.status()), `应提示引擎不可用，实际: ${app.status()}`);
});

runTest('D7 worker 内部上报 ERROR（WASM 实例化失败）必须给出可见提示', async () => {
  const app = loadApp();
  app.deliver({ type: 'ERROR', error: 'WASM 实例化失败' });
  assert.ok(/引擎/.test(app.status()), `状态栏应提示引擎问题，实际: ${app.status()}`);
  assert.ok(/WASM 实例化失败/.test(app.status()), `应带上具体原因，实际: ${app.status()}`);

  app.start('pve', 'b');
  assert.strictEqual(app.searches().length, 0, '引擎不可用时不应发起搜索');
});

runTest('D7 Worker 无法创建时不得静默卡住', async () => {
  const app = loadApp({ workerThrows: true });
  app.start('pve', 'b');
  assert.strictEqual(app.searches().length, 0, '没有 worker 时不应发起搜索');
  assert.ok(/引擎/.test(app.status()), `应提示引擎不可用，实际: ${app.status()}`);
});

// ======================= D8 引擎就绪看门狗 =======================

runTest('D8 worker 完全无响应时看门狗必须报超时', async () => {
  const app = loadApp();
  app.timers.advance(14000);
  assert.ok(!/超时/.test(app.status()), `未到时限不应报错，实际: ${app.status()}`);

  app.timers.advance(2000);
  assert.ok(/超时/.test(app.status()), `超时应报错，实际: ${app.status()}`);
  assert.ok(/引擎/.test(app.status()), `应说明是引擎问题，实际: ${app.status()}`);
});

runTest('D8 超时后不得再发起搜索', async () => {
  const app = loadApp();
  app.timers.advance(20000);
  app.start('pve', 'b');
  assert.strictEqual(app.searches().length, 0, '引擎不可用时不应发起搜索');
  assert.ok(/超时/.test(app.status()), `应保持超时提示，实际: ${app.status()}`);
});

runTest('D8 收到 READY 后看门狗不得误报', async () => {
  const app = loadApp();
  app.deliver({ type: 'READY' });
  app.timers.advance(60000);
  assert.ok(!/超时/.test(app.status()), `READY 后不应报超时，实际: ${app.status()}`);

  app.start('pve', 'b');
  assert.strictEqual(app.searches().length, 1, 'READY 后应能正常发起搜索');
});

runTest('D8 引擎有搜索输出时看门狗不得误报', async () => {
  const app = loadApp();
  app.start('pve', 'b');
  app.deliverInfo({ depth: 6, score: 10, time: 100, nodes: 1000 }, 1);
  app.timers.advance(60000);
  assert.ok(!/超时/.test(app.status()), `引擎有输出时不应报超时，实际: ${app.status()}`);
});

runTest('D8 已报具体错误后看门狗不得覆盖原因', async () => {
  const app = loadApp();
  app.deliver({ type: 'ERROR', error: 'WASM 实例化失败' });
  const after = app.status();
  app.timers.advance(60000);
  assert.strictEqual(app.status(), after, '看门狗不应覆盖更具体的错误原因');
  assert.ok(/WASM 实例化失败/.test(app.status()), `应保留具体原因，实际: ${app.status()}`);
});

runTest('D8 超时后引擎迟到就绪应恢复可用（避免慢机器被永久锁死）', async () => {
  const app = loadApp();
  app.timers.advance(20000);
  assert.ok(/超时/.test(app.status()), `应先报超时，实际: ${app.status()}`);

  app.deliver({ type: 'READY' });   // 引擎迟到就绪
  app.start('pve', 'b');
  assert.strictEqual(app.searches().length, 1, '迟到就绪后应恢复可用，不得永久锁死');
});

// ======================= D9 校准期间关闭语音 =======================

runTest('D9 校准期间关闭语音后，迟到的 startAuto 完成不得复活浮层与状态', async () => {
  const app = loadApp({ startAutoHangs: true });
  app.start('pve', 'r');

  const opening = app.click('voicebtn');   // 麦克风校准中：startAuto 挂起
  await null;
  assert.strictEqual(app.overlayVisible(), true, '校准中应显示浮层');
  assert.strictEqual(app.overlayState(), 'calibrating', '浮层应处于校准态');

  await app.click('voicebtn');             // 校准期间用户关闭语音
  assert.strictEqual(app.overlayVisible(), false, '关闭语音后浮层应隐藏');
  assert.strictEqual(app.voiceBtnOn(), false, '关闭语音后按钮应熄灭');

  app.voice().releaseStartAuto();          // 校准静默结束（asr.js 代次已变）
  await opening;

  assert.strictEqual(app.overlayVisible(), false, '校准结束后不得复活浮层');
  assert.strictEqual(app.status(), '语音控制已关闭', `不得覆盖"已关闭"提示，实际: ${app.status()}`);
  assert.strictEqual(app.voiceBtnOn(), false, '不得重新点亮语音按钮');
});

// ---------------- 顺序执行（部分用例含 await） ----------------

(async () => {
  for (const t of pending) {
    try {
      await t.fn();
      console.log(`[PASS] ${t.name}`);
      passedTests++;
    } catch (err) {
      console.error(`[FAIL] ${t.name}:`, err.message);
    }
  }
  console.log(`\n测试汇总: ${passedTests} / ${totalTests} 通过.`);
  process.exit(passedTests === totalTests ? 0 : 1);
})();
