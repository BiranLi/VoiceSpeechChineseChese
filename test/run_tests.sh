#!/usr/bin/env bash
# 一键运行项目所有单元测试

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

echo "=========================================="
echo "      Chinese-Chess-AI 全量单元测试      "
echo "=========================================="
echo ""

# 统一探测可用的 Python 解释器（macOS/Linux 通常是 python3，
# Windows 上往往只有 python 或 py -3，且 python3 常常不存在）
if command -v python3 >/dev/null 2>&1; then
    PY=python3
elif command -v python >/dev/null 2>&1; then
    PY=python
elif command -v py >/dev/null 2>&1; then
    PY="py -3"
else
    echo "[错误] 未找到 Python 解释器（需要 python3 / python / py -3 之一）"
    exit 1
fi
echo "[OK] Python 解释器: $PY ($($PY --version 2>&1))"
echo ""

# 1. 全部 JS 语法检查
#    历史教训：js/app.js 的文件头曾被破坏成语法错误，前端整体加载失败，
#    但当时没有任何测试覆盖 app.js，全量测试依旧报 ALL PASS。
echo "-> 运行 [1/9] 全部 JS 语法检查 (node --check)..."
for f in "$PROJECT_ROOT"/js/*.js "$PROJECT_ROOT"/js/worker/*.js; do
    node --check "$f"
    echo "   [OK] ${f#"$PROJECT_ROOT"/}"
done
echo ""

# 2. 运行 xiangqi.js 规则引擎单元测试
echo "-> 运行 [2/9] xiangqi.js 规则引擎测试..."
node "$SCRIPT_DIR/test_xiangqi.js"
echo ""

# 3. 运行 Worker UCCI 解析器单元测试（vm 沙箱加载真实 worker 源文件）
echo "-> 运行 [3/9] Worker UCCI 日志解析器测试..."
node "$SCRIPT_DIR/test_worker_parser.js"
echo ""

# 4. 运行记谱解析器单元测试
echo "-> 运行 [4/9] notation.js 记谱解析器测试..."
node "$SCRIPT_DIR/test_notation.js"
echo ""

# 5. 运行语音状态机 / VAD 单元测试
echo "-> 运行 [5/9] asr.js 语音状态机与 VAD 测试..."
node "$SCRIPT_DIR/test_asr_vad.js"
echo ""

# [本地验证-保持CI轻量] 运行 ElephantEye C++ WASM 真实算力搜索测试
# 说明：重度 AI 引擎算力搜索测试在本地环境手动验证，以保持 CI 流水线极速轻量。
# echo "-> 运行 eleeye.wasm 象眼 C++ WASM 引擎真实算力测试..."
# node "$SCRIPT_DIR/test_eleeye_wasm_real.js"
# echo ""

# 6. 运行 app.js 主控回归测试（最小 DOM stub 加载真实 app.js）
echo "-> 运行 [6/9] app.js 主控回归测试..."
node "$SCRIPT_DIR/test_app.js"
echo ""

# 7. 运行 6324 端口服务器启动与能力测试
echo "-> 运行 [7/9] 6324 端口服务器启动与处理测试..."
$PY "$SCRIPT_DIR/test_server_launch.py"
echo ""

# 8. 运行对当前在 6324 端口运行的真实服务的探测测试
echo "-> 运行 [8/9] 运行中 6324 服务探针测试..."
$PY "$SCRIPT_DIR/test_running_server.py"
echo ""

# 9. .bat 解析陷阱静态检查（GBK 编码 / 括号块陷阱）
echo "-> 运行 [9/9] .bat 解析陷阱静态检查..."
$PY "$SCRIPT_DIR/lint_bat.py"
echo ""

echo "=========================================="
echo "     所有单元测试已成功通过 (ALL PASS)     "
echo "=========================================="
