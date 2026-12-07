/**
 * eleeye.worker.js - 象眼 WASM 引擎 Web Worker 算力桥接器
 * 严格连接真实象眼 WASM 实例与 UCCI 协议，零伪造数据
 *
 * @engine ElephantEye (象眼中国象棋引擎)
 * @author 黄晨 (Morning Yellow)
 * @license GNU Lesser General Public License v2.1 (LGPL v2.1)
 * @see third-party/eleeye
 */

var wasmModule = null;
var searchPending = null;
var currentSearchId = 0;   // 当前正在执行的搜索代次（主线程传入），用于让主线程丢弃过期结果

// 使用 Emscripten 工厂模式异步初始化象眼 WASM 模块
try {
  importScripts('eleeye.js');
  if (typeof createEleeyeModule === 'function') {
    createEleeyeModule({
      noInitialRun: true,
      print: function (text) {
        if (!text) return;
        handleEngineStdoutLine(text);
      },
      printErr: function (text) {
        console.warn('[ElephantEye WASM Engine Log]', text);
      }
    }).then(function (mod) {
      wasmModule = mod;
      if (typeof wasmModule.ccall === 'function') {
        wasmModule.ccall('init_eleeye_engine', null, [], []);
      }
      self.postMessage({ type: 'READY' });
      if (searchPending) {
        executeSearch(searchPending.fen, searchPending.movetime);
        searchPending = null;
      }
    }).catch(function (err) {
      console.error('象眼 WASM 模块实例化失败:', err);
      // 必须上报主线程：否则界面会永远停在"AI 正在思考中"，玩家无从判断发生了什么
      self.postMessage({
        type: 'ERROR',
        error: 'WASM 实例化失败: ' + ((err && err.message) ? err.message : String(err))
      });
    });
  } else {
    self.postMessage({
      type: 'ERROR',
      error: 'eleeye.js 未导出 createEleeyeModule（胶水代码与 WASM 不匹配）'
    });
  }
} catch (e) {
  console.error('加载 eleeye.js 胶水代码失败:', e);
  self.postMessage({
    type: 'ERROR',
    error: '加载 eleeye.js 失败: ' + ((e && e.message) ? e.message : String(e))
  });
}

self.onmessage = function (e) {
  const data = e.data || {};
  const type = data.type;

  if (type === 'INIT') {
    if (wasmModule) {
      self.postMessage({ type: 'READY' });
    }
  } else if (type === 'SEARCH') {
    const fen = data.fen;
    const movetime = data.movetime || 5000;
    // 引擎的 execute_ucci_command 是同步阻塞的：搜索期间无法响应 stop，
    // 因此用代次 id 让主线程识别并丢弃过期结果。
    currentSearchId = (typeof data.id === 'number') ? data.id : 0;

    if (!wasmModule) {
      searchPending = { fen: fen, movetime: movetime };
    } else {
      executeSearch(fen, movetime);
    }
  }
};

// 向 WASM 象眼引擎发送 UCCI 指令
function sendUCCICmdToEngine(cmd) {
  if (wasmModule && typeof wasmModule.ccall === 'function') {
    try {
      wasmModule.ccall('execute_ucci_command', null, ['string'], [cmd]);
    } catch (e) {
      console.error('发送 UCCI 指令到 WASM 引擎失败:', e);
    }
  }
}

function executeSearch(fen, movetime) {
  sendUCCICmdToEngine(`position fen ${fen}`);
  sendUCCICmdToEngine(`go movetime ${movetime}`);
}

/**
 * 监听并解析象眼引擎标准输出 stdout 每一行的 UCCI 字符串
 */
var currentSearchStats = null;
var maxSearchDepth = 0;

function handleEngineStdoutLine(line) {
  if (!line) return;
  line = line.trim();

  // 1. 解析 UCCI 实时搜索状态 info 消息
  if (line.startsWith('info')) {
    const info = parseUcciInfoLine(line);
    if (info) {
      if (!currentSearchStats) {
        currentSearchStats = { depth: '-', nodes: '-', nps: '-', time: '-', score: null };
      }
      if (info.depth !== undefined) {
        maxSearchDepth = Math.max(maxSearchDepth, info.depth);
        currentSearchStats.depth = maxSearchDepth;
      }
      if (info.nodes !== undefined) currentSearchStats.nodes = info.nodes;
      if (info.nps !== undefined) currentSearchStats.nps = info.nps;
      if (info.time !== undefined) currentSearchStats.time = info.time;
      if (info.score !== undefined) currentSearchStats.score = info.score;

      self.postMessage({
        type: 'INFO',
        info: info,
        id: currentSearchId
      });
    }
  }
  // 2. 解析引擎最终决策 bestmove / nobestmove 消息
  //    nobestmove 出现在和棋、重复局面或无合法着法时；若不通知主线程，
  //    界面会永久停在"AI 正在思考中"。
  else if (line.startsWith('bestmove') || line.startsWith('nobestmove')) {
    const parts = line.split(/\s+/);
    const bestMove = line.startsWith('bestmove') ? (parts[1] || null) : null;
    if (!currentSearchStats) {
      currentSearchStats = { depth: '-', nodes: '-', nps: '-', time: '-', score: null };
    }
    if (maxSearchDepth > 0) {
      currentSearchStats.depth = maxSearchDepth;
    }
    self.postMessage({
      type: 'BEST_MOVE',
      move: bestMove,
      info: currentSearchStats,
      id: currentSearchId
    });
    currentSearchStats = null;
    maxSearchDepth = 0;
  }
}

/**
 * 解析 UCCI info 文本流
 * 例如: "info depth 10 score 120 time 1500 nodes 350000 pv h2e2..."
 */
function parseUcciInfoLine(line) {
  const tokens = line.split(/\s+/);
  const result = {};

  for (let i = 1; i < tokens.length - 1; i++) {
    const key = tokens[i];
    const val = tokens[i + 1];

    if (key === 'depth') result.depth = parseInt(val, 10);
    else if (key === 'score') result.score = parseInt(val, 10);
    else if (key === 'time') result.time = parseInt(val, 10);
    else if (key === 'nodes') result.nodes = parseInt(val, 10);
    else if (key === 'nps') result.nps = parseInt(val, 10);
  }

  if (result.nodes !== undefined && result.time !== undefined && result.time > 0 && result.nps === undefined) {
    result.nps = Math.round((result.nodes * 1000) / result.time);
  }

  return (Object.keys(result).length > 0) ? result : null;
}
