#!/usr/bin/env bash
#
# extractor-bench.sh — 可复现地测量 runtime.tar.gz 解压各环节耗时
#
# 目标：把「解压 71,429 条目 / 1.15GB」拆成三个正交环节，定位瓶颈是 CPU(inflate)
#       还是 IO(写盘/文件数)。真机 app 内耗时无法在本机直接测，需用 logcat 时间戳，
#       本脚本测的是同一份 tar.gz 在本机（容器）的底层数字。
#
# 用法：
#   TARBALL=/path/to/runtime.tar.gz bash scripts/extractor-bench.sh [runs]
#
# 输出一张对比表：
#   A. gunzip 纯解压（gzip -dc > /dev/null）         —— inflate CPU 下界
#   B. 纯写盘（cp -a 已解压目录）                     —— IO/文件数下界
#   C. 原生 tar 整包解压（gzip + tar 解压+写盘）      —— 参考实现（C 内已流水线）
#
# 结论判读：若 A ≈ C → 瓶颈是 gzip DEFLATE 单流 CPU；若 B ≈ C → 瓶颈是 IO/文件数。
#
set -euo pipefail

TARBALL="${TARBALL:-app/src/main/assets/runtime.tar.gz}"
RUNS="${1:-3}"
WORK="$(mktemp -d /tmp/dshago-extractor-bench.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

if [ ! -f "$TARBALL" ]; then
  echo "找不到 tarball: $TARBALL" >&2
  exit 1
fi

# ---------- 基础信息 ----------
COMP=$(stat -c '%s' "$TARBALL")
RAW=$(gzip -l "$TARBALL" | awk 'NR==2 {print $2}')
RAW_MB=$(awk "BEGIN{printf \"%.1f\", $RAW/1048576}")
COMP_MB=$(awk "BEGIN{printf \"%.1f\", $COMP/1048576}")
ENTRIES=$(tar -tzf "$TARBALL" | wc -l | tr -d ' ')

echo "===================================================================="
echo "tarball : $TARBALL"
echo "压缩     : ${COMP_MB} MB (${COMP} bytes)"
echo "解压     : ${RAW_MB} MB (${RAW} bytes)"
echo "条目     : ${ENTRIES}"
echo "===================================================================="

# ---------- A. gunzip 纯解压 ----------
echo ""
echo "[A] gunzip 纯解压 (gzip -dc > /dev/null)，${RUNS} 次"
for i in $(seq 1 "$RUNS"); do
  t0=$(date +%s.%N)
  gzip -dc "$TARBALL" > /dev/null
  t1=$(date +%s.%N)
  awk "BEGIN{printf \"  run$i: %.3f s  (%.1f MB/s)\n\", $t1-$t0, $RAW/1048576/($t1-$t0)}"
done

# ---------- B. 纯写盘 ----------
# 先解压一份到 $WORK/src，再对它反复 cp -a，测纯 IO/文件数。
echo ""
echo "[B] 准备已解压目录（仅一次，不计入耗时）..."
mkdir -p "$WORK/src"
tar -xzf "$TARBALL" -C "$WORK/src"

echo "[B] 纯写盘 (cp -a 已解压目录)，${RUNS} 次"
for i in $(seq 1 "$RUNS"); do
  rm -rf "$WORK/dst$i"
  t0=$(date +%s.%N)
  cp -a "$WORK/src" "$WORK/dst$i"
  t1=$(date +%s.%N)
  awk "BEGIN{printf \"  run$i: %.3f s  (%.1f MB/s)\n\", $t1-$t0, $RAW/1048576/($t1-$t0)}"
done

# ---------- C. 原生 tar 整包解压 ----------
echo ""
echo "[C] 原生 tar 整包解压 (tar -xzf)，${RUNS} 次"
for i in $(seq 1 "$RUNS"); do
  rm -rf "$WORK/out$i"; mkdir -p "$WORK/out$i"
  t0=$(date +%s.%N)
  tar -xzf "$TARBALL" -C "$WORK/out$i"
  t1=$(date +%s.%N)
  awk "BEGIN{printf \"  run$i: %.3f s\n\", $t1-$t0}"
done

FILES=$(find "$WORK/out$RUNS" -type f | wc -l | tr -d ' ')
echo ""
echo "===================================================================="
echo "写盘文件数: ${FILES}"
echo "===================================================================="
echo "判读：A≈C → inflate CPU 瓶颈；B≈C → IO/文件数瓶颈；"
echo "      app 内 10.9–13.2s 与 C 的差值 = Kotlin/ART 单线程串行 + 每文件 chmod/mkdirs/Path 规范化开销"
