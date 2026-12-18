#!/bin/bash
# 可重放补丁：让 worker 会话拿到 mcp__memory__* 工具
# 背景：src/app/sessions.ts 的 WORK_TOOLS 是静态白名单，MCP 工具名运行时才有，
# 所以加一份前缀白名单（只放 mcp__memory__，不通配）。lib/ 是 tsdown 构建产物，
# 改完 src 必须重新 build 才生效。
#
# 这段改动在源码 checkout（profile 里是 link:）里，不随 npx 重装丢失；
# 但如果仓库被 reset / 重新 clone，用本脚本重放。
set -euo pipefail
cd "$(dirname "$0")/.."
PATCH=patches/0001-worker-allow-mcp-memory.patch
if grep -q "WORK_MCP_PREFIXES" src/app/sessions.ts 2>/dev/null; then
  echo "已应用（src/app/sessions.ts 里有 WORK_MCP_PREFIXES），跳过"
else
  git apply --check "$PATCH" 2>/dev/null || { echo "补丁与当前源码不匹配，请人工处理"; exit 2; }
  git apply "$PATCH"
  echo "已应用 $PATCH"
fi
pnpm build >/dev/null 2>&1 && echo "已重建 lib/" || { echo "build 失败"; exit 3; }
grep -q "WORK_MCP_PREFIXES" lib/index.js && echo "lib/index.js 已含改动" || { echo "lib 未生效"; exit 4; }
echo "完成：需重启 dsh-superagent.service 才生效"
