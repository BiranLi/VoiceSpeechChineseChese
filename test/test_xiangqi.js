/**
 * test_xiangqi.js - xiangqi.js 规则裁判引擎单元测试
 */

const assert = require('assert');
const path = require('path');

// 引入被测单元
const Xiangqi = require(path.join(__dirname, '../js/xiangqi.js')).Xiangqi;

console.log('== 单元测试开始: js/xiangqi.js ==');

let passedTests = 0;
let totalTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`[PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`[FAIL] ${name}:`, err.message);
  }
}

// 1. 测试开局标准 FEN 加载与序列化
runTest('初始标准 FEN 码加载与匹配', () => {
  const game = new Xiangqi();
  const initialFen = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
  assert.strictEqual(game.fen(), initialFen);
});

// 2. 测试别马腿规则阻断
runTest('马走日别马腿阻断检测', () => {
  const game = new Xiangqi();
  // 初始局面下，红马在 h0 (8 * 9 + 7 = 79)，准备走到 g2 (7 * 9 + 6 = 69)，马腿在 h1 (79)，无阻挡
  // 测试一个被别马腿的动作：如果马腿在 70 (h2) 有子，则跳往 61 被阻断
  game.board[70] = { type: 'r', color: 'r' }; // 放置别腿子
  const moveResult = game.move(79, 61);
  assert.strictEqual(moveResult, null, '别马腿时应拒绝非法落子');
});

// 3. 测试红相过河限制与塞象眼
runTest('红相过河限制检测', () => {
  const game = new Xiangqi();
  // 红相在 c0 (81)，尝试过河到过河位置
  game.board[38] = { type: 'b', color: 'r' }; // 4*9+2=38
  const moveResult = game.isLegalMove(38, 20); // 过河到 row 2
  assert.strictEqual(moveResult, false, '相过河应被严格拒绝');
});

// 4. 测试仕/士九宫格界限限制
runTest('仕/士九宫格范围界限检测', () => {
  const game = new Xiangqi();
  // 红仕在 d0 (8 * 9 + 3 = 75)，尝试走九宫格外部
  const isLegal = game.isLegalMove(75, 65);
  assert.strictEqual(isLegal, false, '士走出九宫格应被拒绝');
});

// 5. 测试悔棋 undo 功能
runTest('悔棋 undo 状态恢复', () => {
  const game = new Xiangqi('rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1');
  // 炮二平五 (row 7 col 7 -> 70 到 row 7 col 4 -> 67)
  const ucci = game.move(70, 67);
  assert.ok(ucci, '炮二平五应该执行成功');
  assert.strictEqual(game.turn, 'b');

  const undone = game.undo();
  assert.ok(undone, '悔棋应当成功返回');
  assert.strictEqual(game.turn, 'r');
});

// 6. 测试兵/卒未过河只能直走且不能倒退
runTest('兵未过河限制直走与不可倒退检测', () => {
  const q = new Xiangqi();
  // 中兵 (Row 6, Col 4 -> 58) 进一 (Row 5, Col 4 -> 49) 合法
  assert.ok(q.isLegalMove(58, 49), '中兵直进一格合法');
  // 中兵平移 (sq 58 到 sq 59) 在未过河时非法
  assert.ok(!q.isLegalMove(58, 59), '中兵未过河不可横走');
  // 中兵退一 (sq 58 到 sq 67) 非法
  assert.ok(!q.isLegalMove(58, 67), '兵不可倒退');
});

// 7. 测试炮不吃子需无子阻隔，吃子需隔一子
runTest('炮不吃子无障碍与吃子隔一子检测', () => {
  const q = new Xiangqi();
  // 炮二 (Row 7, Col 1 -> 64) 平五 (Row 7, Col 4 -> 67) 路径中间无障碍合法
  assert.ok(q.isLegalMove(64, 67), '炮平五无障碍合法');
  // 炮二进七 (sq 64 到 sq 1 敌马) 中间隔黑炮(sq 19) 恰好 1 子 -> 隔山打炮合法
  assert.ok(q.isLegalMove(64, 1), '炮隔 1 子打敌马合法');
  // 炮二进五 (sq 64 到 sq 19 敌炮) 路径中间无隔子直接吃 -> 非法
  assert.ok(!q.isLegalMove(64, 19), '炮无隔子吃敌炮非法');
});

// 8. 送将非法：走完后自己的帅被黑车将军
runTest('送将（走完后自己被将军）应被拒绝', () => {
  // 黑将在 a9(col0)，黑车在 d9(col3)；红帅在 e0(col4)，红方走
  const game = new Xiangqi('k2r5/9/9/9/9/9/9/9/9/4K4 w - - 0 1');
  // 帅平到 d0(col3)：与黑车同列且中间无子 -> 送将，必须拒绝
  assert.strictEqual(game.isLegalMove(85, 84), false, '帅走到黑车所在列应判送将');
  assert.strictEqual(game.move(85, 84), null, '送将着法不应被执行');
  // 帅平到 f0(col5)：无子攻击，且不与黑将照面 -> 合法
  assert.strictEqual(game.isLegalMove(85, 86), true, '帅走到安全列应合法');
});

// 9. 将帅照面非法：走完后两将同列且中间无子
runTest('将帅照面（飞将）应被拒绝', () => {
  // 黑将在 e9(col4)，红帅在 e0(col4)，红相在 e5(col4) 挡住；红方走
  const game = new Xiangqi('4k4/9/9/9/9/4B4/9/9/9/4K4 w - - 0 1');
  assert.strictEqual(game.kingsFacing(), false, '初始有相阻挡，不应判照面');
  // 相飞到 c3(7,2)：离开 e 列 -> 两将照面，必须拒绝
  assert.strictEqual(game.isLegalMove(49, 65), false, '相离开阻挡列应判将帅照面');
  // 相飞到 g3(7,6)：同样离开 e 列 -> 拒绝
  assert.strictEqual(game.isLegalMove(49, 69), false, '相离开阻挡列应判将帅照面');
});

// 10. 将死判定：被将军且无合法着法
runTest('in_checkmate 将死判定', () => {
  // 黑将在 e9(col4) 被红车 h9(col8) 沿第 0 行将军；红兵 e7(2,4) 控制 e8(1,4)
  const game = new Xiangqi('4k3R/9/4P4/9/9/9/9/9/9/K8 b - - 0 1');
  assert.strictEqual(game.inCheck('b'), true, '黑将应处于被将军状态');
  assert.strictEqual(game.hasLegalMove(), false, '黑方应无合法着法');
  assert.strictEqual(game.in_checkmate(), true, '应判将死');
  assert.strictEqual(game.in_stalemate(), false, '被将军时不应判困毙');
});

// 11. 困毙判定：未被将军但无合法着法
runTest('in_stalemate 困毙判定', () => {
  // 黑将在 d9(col3)；红兵 e8(1,4) 同时控制 e9(0,4) 与 d8(1,3)；黑将未被将军
  const game = new Xiangqi('3k5/4P4/9/9/9/9/9/9/9/K8 b - - 0 1');
  assert.strictEqual(game.inCheck('b'), false, '黑将不应被将军');
  assert.strictEqual(game.hasLegalMove(), false, '黑方应无合法着法');
  assert.strictEqual(game.in_stalemate(), true, '应判困毙');
  assert.strictEqual(game.in_checkmate(), false, '未被将军不应判将死');
});

// 12. 开局不应误判终局
runTest('开局不应误判将死或困毙', () => {
  const game = new Xiangqi();
  assert.strictEqual(game.inCheck('r'), false, '开局红方不应被将军');
  assert.strictEqual(game.hasLegalMove(), true, '开局红方应有合法着法');
  assert.strictEqual(game.in_checkmate(), false, '开局不应判将死');
  assert.strictEqual(game.in_stalemate(), false, '开局不应判困毙');
  assert.strictEqual(game.kingsFacing(), false, '开局两将不应照面');
});

console.log(`\n测试汇总: ${passedTests} / ${totalTests} 通过.`);
if (passedTests !== totalTests) {
  process.exit(1);
}
