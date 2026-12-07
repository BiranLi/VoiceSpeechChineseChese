/**
 * test_worker_parser.js - js/worker/eleeye.worker.js 单元测试
 *
 * 重要：本测试通过 vm 沙箱加载**真实的 worker 源文件**，不再在测试里重新实现一份
 * 解析函数。历史版本在测试内复制了一份 parseUcciInfoLine/parseBestMoveLine，
 * 属于自证式测试：worker 真实实现坏掉时测试依然全绿。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

console.log('== 单元测试开始: js/worker/eleeye.worker.js UCCI 解析器 ==');

let passedTests = 0;
let totalTests = 0;
const pending = [];

function runTest(name, fn) {
  totalTests++;
  pending.push({ name, fn });
}

// 在 vm 沙箱里加载真实 worker：importScripts 置空（不加载 WASM 胶水），
// self.postMessage 收集 worker 发给主线程的消息。
// options.importScriptsThrows 模拟胶水代码加载失败；
// options.createEleeyeModule 注入自定义工厂（可返回 rejected promise 模拟实例化失败）。
function loadWorker(options) {
  options = options || {};
  const code = fs.readFileSync(path.join(__dirname, '../js/worker/eleeye.worker.js'), 'utf8');
  const messages = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    importScripts: options.importScriptsThrows
      ? function () { throw new Error('Failed to load eleeye.js'); }
      : function () { /* 不加载 eleeye.js，只测桥接层逻辑 */ },
    self: null
  };
  if (options.createEleeyeModule) sandbox.createEleeyeModule = options.createEleeyeModule;
  sandbox.self = {
    postMessage(msg) { messages.push(msg); },
    onmessage: null
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, messages };
}

function search(worker, id) {
  worker.sandbox.self.onmessage({ data: { type: 'SEARCH', fen: '4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1', movetime: 100, id } });
}

// 1. 标准 UCCI info 字符串解析（真实实现）
runTest('标准 UCCI info 字段提取与 NPS 自动计算', () => {
  const { sandbox } = loadWorker();
  const info = sandbox.parseUcciInfoLine('info depth 12 score 150 time 2000 nodes 500000 pv h2e2');

  assert.ok(info, '应解析出 info 对象');
  assert.strictEqual(info.depth, 12);
  assert.strictEqual(info.score, 150);
  assert.strictEqual(info.time, 2000);
  assert.strictEqual(info.nodes, 500000);
  assert.strictEqual(info.nps, 250000); // 500000 * 1000 / 2000 = 250000
});

// 2. bestmove 提取（真实实现，验证发给主线程的消息）
runTest('UCCI bestmove 指令提取', () => {
  const w = loadWorker();
  w.sandbox.handleEngineStdoutLine('bestmove h2e2 ponder h9g7');

  const best = w.messages.filter(m => m.type === 'BEST_MOVE');
  assert.strictEqual(best.length, 1, '应发出 1 条 BEST_MOVE');
  assert.strictEqual(best[0].move, 'h2e2');
});

// 3. 负数评估分解析
runTest('负数评估分 (黑优) 正确解析', () => {
  const { sandbox } = loadWorker();
  const info = sandbox.parseUcciInfoLine('info depth 8 score -320 time 1000 nodes 100000');

  assert.strictEqual(info.score, -320);
});

// 4. 搜索代次：SEARCH 带的 id 必须回传到 INFO 与 BEST_MOVE
runTest('搜索代次 id 回传到 INFO 与 BEST_MOVE', () => {
  const w = loadWorker();
  search(w, 7);
  w.sandbox.handleEngineStdoutLine('info depth 6 score 20 time 100 nodes 1000 pv h2e2');
  w.sandbox.handleEngineStdoutLine('bestmove h2e2');

  const info = w.messages.find(m => m.type === 'INFO');
  const best = w.messages.find(m => m.type === 'BEST_MOVE');
  assert.ok(info, '应发出 INFO');
  assert.ok(best, '应发出 BEST_MOVE');
  assert.strictEqual(info.id, 7, 'INFO 应带上发起搜索的 id');
  assert.strictEqual(best.id, 7, 'BEST_MOVE 应带上发起搜索的 id');
});

// 5. 过期代次可辨识：两次 SEARCH 后，结果必须带最新 id
runTest('连续两次搜索时结果带最新代次 id', () => {
  const w = loadWorker();
  search(w, 1);
  search(w, 2);
  w.sandbox.handleEngineStdoutLine('bestmove h2e2');

  const best = w.messages.find(m => m.type === 'BEST_MOVE');
  assert.strictEqual(best.id, 2, '应带上最后一次搜索的 id，供主线程丢弃过期结果');
});

// 6. nobestmove 必须通知主线程（否则将死/和棋后界面永久卡住）
runTest('nobestmove 产出 move=null 的 BEST_MOVE', () => {
  const w = loadWorker();
  search(w, 3);
  w.sandbox.handleEngineStdoutLine('nobestmove');

  const best = w.messages.filter(m => m.type === 'BEST_MOVE');
  assert.strictEqual(best.length, 1, 'nobestmove 不应被静默丢弃');
  assert.strictEqual(best[0].move, null, '无着可走时 move 应为 null');
  assert.strictEqual(best[0].id, 3);
});

// 7. 奇数 token 的 info 行（currmove）不得污染统计
runTest('currmove 行不产生 INFO 消息', () => {
  const w = loadWorker();
  search(w, 1);
  w.sandbox.handleEngineStdoutLine('info currmove h2e2 currmovenumber 1');

  assert.strictEqual(w.messages.filter(m => m.type === 'INFO').length, 0, '无可识别字段时不应发 INFO');
});

// 8. 聚合统计：bestmove 携带本轮最大深度与最新节点数
runTest('bestmove 携带本轮聚合统计（最大深度）', () => {
  const w = loadWorker();
  search(w, 1);
  w.sandbox.handleEngineStdoutLine('info depth 6 score 10 time 100 nodes 1000 pv h2e2');
  w.sandbox.handleEngineStdoutLine('info depth 9 score 20 time 200 nodes 5000 pv h2e2');
  w.sandbox.handleEngineStdoutLine('bestmove h2e2');

  const best = w.messages.find(m => m.type === 'BEST_MOVE');
  assert.strictEqual(best.info.depth, 9, '应保留本轮最大深度');
  assert.strictEqual(best.info.nodes, 5000, '应保留最新节点数');
  assert.strictEqual(best.info.score, 20);
});

// 9. 引擎加载失败必须上报主线程（否则界面永久停在"AI 正在思考中"）
runTest('胶水代码加载失败（importScripts 抛错）时上报 ERROR', () => {
  const w = loadWorker({ importScriptsThrows: true });
  const errs = w.messages.filter(m => m.type === 'ERROR');
  assert.strictEqual(errs.length, 1, '应上报 1 条 ERROR');
  assert.ok(/eleeye\.js/.test(errs[0].error), `应带上原因，实际: ${errs[0].error}`);
});

runTest('胶水代码未导出 createEleeyeModule 时上报 ERROR', () => {
  const w = loadWorker();
  const errs = w.messages.filter(m => m.type === 'ERROR');
  assert.strictEqual(errs.length, 1, '应上报 1 条 ERROR');
  assert.ok(/createEleeyeModule/.test(errs[0].error), `应带上原因，实际: ${errs[0].error}`);
});

runTest('WASM 实例化失败（promise reject）时上报 ERROR', async () => {
  const w = loadWorker({ createEleeyeModule: () => Promise.reject(new Error('wasm boom')) });
  await new Promise(r => setTimeout(r, 0));
  const errs = w.messages.filter(m => m.type === 'ERROR');
  assert.strictEqual(errs.length, 1, '应上报 1 条 ERROR');
  assert.ok(/wasm boom/.test(errs[0].error), `应带上原因，实际: ${errs[0].error}`);
  assert.strictEqual(w.messages.filter(m => m.type === 'READY').length, 0, '失败时不得谎报 READY');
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
