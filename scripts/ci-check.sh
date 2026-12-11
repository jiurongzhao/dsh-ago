#!/usr/bin/env bash
# CI 护栏（#7 清单项）：本地/CI 均可跑，不联网、不改产物。
# 校验：start.js 语法、控制面单测、payload 必需文件、资产存在、shell 语法。
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
FAIL=0
say() { printf '%s\n' "$*"; }
ok() { say "  OK   $*"; }
bad() { say "  FAIL $*"; FAIL=1; }

NODE_BIN="${NODE_BIN:-node}"
command -v "$NODE_BIN" >/dev/null 2>&1 || NODE_BIN=/opt/node26/bin/node

say "== 1) JS 语法 =="
for f in server/start.js control/hook.mjs control/audit-rotate.mjs; do
  [ -f "$f" ] || { bad "缺少 $f"; continue; }
  if "$NODE_BIN" --check "$f" 2>/dev/null; then ok "$f"; else bad "$f 语法错误"; fi
done

say "== 1.5) 控制面契约校验 =="
if "$NODE_BIN" scripts/check-control-api.mjs >/tmp/dshago-control-api.log 2>&1; then
  ok "control-api fixtures（$(grep -c '^OK' /tmp/dshago-control-api.log) 项）"
else
  bad "control-api fixtures 校验失败（见 /tmp/dshago-control-api.log）"
fi

say "== 2) 控制面单测 =="
if compgen -G "control/*.test.mjs" >/dev/null; then
  if "$NODE_BIN" --test control/*.test.mjs >/tmp/dshago-ci-tests.log 2>&1; then
    ok "control tests（$(grep -cE '^ok ' /tmp/dshago-ci-tests.log 2>/dev/null || echo '?') 行 ok）"
  else
    bad "control tests 失败（见 /tmp/dshago-ci-tests.log）"
  fi
else
  bad "未找到 control/*.test.mjs"
fi

say "== 3) payload 必需文件 =="
PAYLOAD="app/src/main/assets/linux-payload.tar.gz"
if [ -f "$PAYLOAD" ]; then
  for entry in rootfast.sh rootfastd tune.sh proot rootfs/; do
    if tar -tzf "$PAYLOAD" 2>/dev/null | grep -qx "$entry" || tar -tzf "$PAYLOAD" 2>/dev/null | grep -q "^${entry%/}/"; then
      ok "payload: $entry"
    else
      bad "payload 缺 $entry"
    fi
  done
else
  bad "缺少 $PAYLOAD"
fi

say "== 4) runtime 资产 =="
for f in app/src/main/assets/runtime.tar.zst app/src/main/assets/runtime.tar.gz; do
  [ -f "$f" ] && ok "$(ls -lh "$f" | awk '{print $9, $5}')"
done

say "== 5) shell 语法 =="
for f in scripts/*.sh; do
  bash -n "$f" 2>/dev/null && ok "$f" || bad "$f 语法错误"
done

say "== 6) 构建版本一致性 =="
VER=$(grep -oE -- '--version-name [0-9.]+' scripts/manual-build.sh | awk '{print $2}' | head -1)
if [ -n "${VER:-}" ]; then ok "manual-build versionName=$VER"; else bad "manual-build 缺 version-name"; fi

if [ "$FAIL" -eq 0 ]; then say "CI OK"; else say "CI FAILED"; fi
exit "$FAIL"
