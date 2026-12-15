#!/usr/bin/env bash
# fetch-github-asset.sh — 从 GitHub Release / raw 下载大资产，带加速源回退、并行 Range、sha256 校验。
#
# 为什么需要：GitHub 直连在国内/云手机上速度波动大；公共加速源（ghfast.top / gh-proxy.* 等）
# 时快时慢甚至临时下线。本脚本对每个分片按镜像列表轮询重试，并强制 size + sha256 校验。
#
# 用法：
#   scripts/fetch-github-asset.sh <url> <out-file> [size] [sha256]
#   GH_MIRRORS="https://ghproxy.org/,https://gh-proxy.org/," scripts/fetch-github-asset.sh ...
#
# 环境变量：
#   GH_MIRRORS      逗号分隔的加速前缀（空前缀=直连）；默认见下方 DEFAULT_MIRRORS
#   GH_CHUNKS       分片数（默认 8；大文件可到 16–24）
#   GH_RETRIES      每分片每镜像重试次数（默认 2）
#   GH_CHUNK_TIMEOUT 单分片超时秒（默认 900）
#
# 注意：加速源是不可信第三方；**校验 sha256 是本脚本的强制要求**（未给 sha256 时只校验 size）。
# 已知实测（2026-12-15 晚，云手机/服务器）：ghfast.top 曾 1–2MB/s 但随后 000；gh-proxy.org ≈155KB/s；
# gh-proxy.com ≈40–200KB/s；gh.ddlc.top 429；ghproxy.net/moeyy/llkk 等 000；直连波动 8KB/s–0.7MB/s，
# 并行 8–16 路直连可到 1–5MB/s。详见 docs/DOWNLOAD-MIRRORS.md。
set -euo pipefail

URL="${1:?用法: fetch-github-asset.sh <url> <out-file> [size] [sha256]}"
OUT="${2:?缺少 out-file}"
SIZE="${3:-0}"
SHA="${4:-}"
DEFAULT_MIRRORS="https://ghfast.top/,https://ghproxy.org/,https://gh-proxy.org/,https://gh-proxy.com/,"
MIRRORS="${GH_MIRRORS:-$DEFAULT_MIRRORS}"
CHUNKS="${GH_CHUNKS:-8}"
RETRIES="${GH_RETRIES:-2}"
TMO="${GH_CHUNK_TIMEOUT:-900}"

if [ "$SIZE" = "0" ]; then
  SIZE=$(curl -sSLI -m 20 "$URL" | awk 'tolower($1)=="content-length:"{gsub("\r","");print $2}' | tail -1)
  [ -n "${SIZE:-}" ] && [ "$SIZE" -gt 0 ] || { echo "无法获取大小；请显式传 size" >&2; exit 2; }
fi
TMP="$(dirname "$OUT")/.dl-$(basename "$OUT")-$$"
mkdir -p "$TMP"; cleanup(){ rm -rf "$TMP"; }; trap cleanup EXIT

# 生成镜像列表（逗号分隔→数组，去空）
IFS=',' read -r -a M <<< "$MIRRORS"
[ "${#M[@]}" -gt 0 ] || M=("")

fetch_chunk() { # idx s e
  local idx="$1" s="$2" e="$3" len=$(( $3 - $2 + 1 )) f="$TMP/p$(printf %03d "$1")"
  local m ui url try
  for ui in "${!M[@]}"; do
    m="${M[$ui]}"
    for try in $(seq 1 "$RETRIES"); do
      curl -sSL --retry 2 --retry-delay 1 --connect-timeout 15 -m "$TMO" -r "$s-$e" "${m}${URL}" > "$f" 2>/dev/null || true
      if [ "$(stat -c%s "$f" 2>/dev/null || echo 0)" = "$len" ]; then echo "$idx ok ${m:-direct}"; return 0; fi
      sleep 2
    done
  done
  echo "chunk $idx failed" >&2; return 1
}

BASE=$(( SIZE / CHUNKS )); REM=$(( SIZE % CHUNKS )); pids=()
for i in $(seq 0 $((CHUNKS-1))); do
  s=$(( i * BASE )); [ "$i" -lt "$REM" ] && s=$(( s + i )) || s=$(( s + REM ))
  len=$(( BASE + (i < REM ? 1 : 0) )); e=$(( s + len - 1 ))
  ( fetch_chunk "$i" "$s" "$e" ) & pids+=($!)
done
fail=0; for p in "${pids[@]}"; do wait "$p" || fail=1; done
[ "$fail" = 0 ] || { echo "存在失败分片" >&2; exit 1; }
cat "$TMP"/p* > "$OUT.tmp"
if [ -n "$SHA" ]; then
  A=$(sha256sum "$OUT.tmp" | cut -d' ' -f1)
  [ "$A" = "$SHA" ] || { echo "sha256 不一致：实际 $A / 期望 $SHA" >&2; rm -f "$OUT.tmp"; exit 1; }
fi
[ "$(stat -c%s "$OUT.tmp")" = "$SIZE" ] || { echo "size 不一致" >&2; rm -f "$OUT.tmp"; exit 1; }
mv "$OUT.tmp" "$OUT"
echo "OK $OUT ($SIZE bytes${SHA:+ sha256=$SHA})"
