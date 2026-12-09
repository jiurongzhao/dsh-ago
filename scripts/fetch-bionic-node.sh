#!/usr/bin/env bash
#
# fetch-bionic-node.sh
#
# 在没有构建机的前提下，从 Termux 官方源拉取 aarch64 的 bionic node + 运行时依赖，
# 校验 sha256、解包合并、把硬编码的 RUNPATH(/data/data/com.termux/files/usr/lib)
# 重定位为 $ORIGIN，产出可直接放到 App filesDir 里以 app uid 执行的 node 运行时。
#
# 产物输出到 server/prebuilt/bionic-node/（大文件不入库，见该目录 README.md 与 SHA256SUMS）。
#
# 用法:
#   scripts/fetch-bionic-node.sh [输出目录]
#   MIRROR=... scripts/fetch-bionic-node.sh   # 覆盖镜像
#
# 依赖(本机容器已具备): curl, ar(binutils), tar(bsdtar), xz, sha256sum, python3
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
OUT="${1:-$REPO_ROOT/server/prebuilt/bionic-node}"
MIRROR="${MIRROR:-https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main}"

# node 26.14.0 (aarch64) 及其运行时依赖（来自 Packages 索引，sha256 与索引一致）
# 字段: 保存文件名 | 相对 pool 路径 | sha256
DEBS=(
  "nodejs_26.14.0_aarch64.deb|n/nodejs|04d8939b6fc4ff3d7c42d46c9700a214813e51e1385451eb2d52725bf269618c"
  "libc++_30_aarch64.deb|libc/libc++|53d0b84a7ba7459024257cb94d5b136fe13ef858567f65a8064b35950799f2ca"
  "openssl_1:3.6.5_aarch64.deb|o/openssl|a2fb7856875e63ef6b90442752e05974813372c3ca86d2513a78ea43c67a0f8b"
  "c-ares_1.34.9_aarch64.deb|c/c-ares|623d84855e176f3f2a415d24c0e1d2f529356f4b5439bb3313e6d7ff0da4585c"
  "libicu_79.1_aarch64.deb|libi/libicu|83c980a010e957738e3567127801d66a1b9bd7e404a4fda98788048ee57d606c"
  "libsqlite_3.54.1-2_aarch64.deb|libs/libsqlite|3f6368dbaa1faf4d6edf2844f6312d5eea25ebf1aea5912bd5cf622f7cb0083c"
  "zlib_1.4_aarch64.deb|z/zlib|e3027565ae50bcd8ba5113c988b589754ae192c9cc3e6afbe3e4ed7c06b2598e"
  "libffi_3.8.3_aarch64.deb|libf/libffi|b02d4d1ce52c70c621f2c550d4b79b465b5ab4b89a0f29719657ccef946de73b"
  "ca-certificates_1:2026.12.03_all.deb|c/ca-certificates|88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540"
  "resolv-conf_1.3-1_all.deb|r/resolv-conf|0305ab0dfde3fdc5adafb673f4b920d20f4532a19cbfa9981429e2428601e974"
)

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/debs" "$WORK/root"

echo "[1/5] 下载 deb ($MIRROR)"
for entry in "${DEBS[@]}"; do
  f="${entry%%|*}"; rest="${entry#*|}"; pool="${rest%%|*}"; want="${rest#*|}"
  url="$MIRROR/pool/main/$pool/$f"
  # 注意: 本机 curl -o 绝对路径会被吞，统一用 > 重定向
  curl -fsS "$url" > "$WORK/debs/$f"
  got="$(sha256sum "$WORK/debs/$f" | awk '{print $1}')"
  if [[ "$got" != "$want" ]]; then
    echo "sha256 不匹配: $f" >&2; echo "  want=$want" >&2; echo "  got =$got" >&2; exit 1
  fi
  echo "  ok  $f"
done

echo "[2/5] 解包并合并到 Termux 前缀 data/data/com.termux/files/usr"
for entry in "${DEBS[@]}"; do
  f="${entry%%|*}"
  d="$WORK/debs/${f%.deb}"
  mkdir -p "$d"
  # ar 解出 control.tar.xz / data.tar.xz；用 cd + 相对名规避 bsdtar 对含 ':' 绝对路径的误判
  (cd "$d" && ar x "$WORK/debs/$f")
  (cd "$d" && tar xf data.tar.xz -C "$WORK/root")
done
PREFIX="$WORK/root/data/data/com.termux/files/usr"

echo "[3/5] 重定位 RUNPATH -> \$ORIGIN（node: \$ORIGIN/../lib；库: \$ORIGIN）"
python3 - "$PREFIX" <<'PYEOF'
import struct, sys, os

def patch(path, new_rpath):
    data = bytearray(open(path, 'rb').read())
    if data[:4] != b'\x7fELF' or data[4] != 2:
        print(f'skip (非 ELF64): {path}'); return
    e_phoff = struct.unpack_from('<Q', data, 0x20)[0]
    e_phentsize = struct.unpack_from('<H', data, 0x36)[0]
    e_phnum = struct.unpack_from('<H', data, 0x38)[0]
    segs = []
    for i in range(e_phnum):
        off = e_phoff + i * e_phentsize
        p_type = struct.unpack_from('<I', data, off)[0]
        p_offset = struct.unpack_from('<Q', data, off + 8)[0]
        p_vaddr = struct.unpack_from('<Q', data, off + 16)[0]
        p_filesz = struct.unpack_from('<Q', data, off + 32)[0]
        segs.append((p_type, p_offset, p_vaddr, p_filesz))
    def v2o(vaddr):
        for (t, off, va, fsz) in segs:
            if t == 1 and va <= vaddr < va + fsz:  # PT_LOAD
                return off + (vaddr - va)
        return None
    dyn = [s for s in segs if s[0] == 2]  # PT_DYNAMIC
    if not dyn:
        print(f'skip (无 PT_DYNAMIC): {path}'); return
    p = v2o(dyn[0][2])
    strtab = rpath = None
    while True:
        tag, val = struct.unpack_from('<QQ', data, p)
        if tag == 0: break
        if tag == 5: strtab = val       # DT_STRTAB
        if tag == 29: rpath = val       # DT_RUNPATH
        if tag == 15 and rpath is None: rpath = val  # DT_RPATH 兜底
        p += 16
    if rpath is None:
        print(f'skip (无 RUNPATH/RPATH): {path}'); return
    roff = v2o(strtab) + rpath
    end = data.index(0, roff)
    cur = bytes(data[roff:end])
    if not cur.startswith(b'/data/data/com.termux/files/usr/lib'):
        print(f'skip (非预期 rpath {cur!r}): {path}'); return
    nb = new_rpath.encode()
    if len(nb) > (end - roff):
        raise SystemExit(f'新 rpath 过长: {path}')
    data[roff:end] = b'\x00' * (end - roff)
    data[roff:roff + len(nb)] = nb
    data[roff + len(nb)] = 0
    open(path, 'wb').write(bytes(data))
    print(f'patched {cur!r} -> {new_rpath!r}: {path}')

prefix = sys.argv[1]
patch(os.path.join(prefix, 'bin/node'), '$ORIGIN/../lib')
for root, _dirs, files in os.walk(os.path.join(prefix, 'lib')):
    for name in files:
        if name.endswith('.so') or '.so.' in name:
            patch(os.path.join(root, name), '$ORIGIN')
PYEOF

echo "[4/5] 产出最小运行时到 $OUT"
# 只清理生成物，保留目录内已提交的说明文件（README.md）
mkdir -p "$OUT"
rm -rf "$OUT/bin" "$OUT/lib" "$OUT/etc" "$OUT/SHA256SUMS"
mkdir -p "$OUT/bin" "$OUT/lib" "$OUT/etc/tls"
cp -a "$PREFIX/bin/node" "$OUT/bin/node"
# 库目录整体保留（含 .so 符号链接与 openssl engines/ossl-modules）
cp -a "$PREFIX/lib/." "$OUT/lib/"
cp -a "$PREFIX/etc/tls/cert.pem" "$OUT/etc/tls/cert.pem"
cp -a "$PREFIX/etc/resolv.conf" "$OUT/etc/resolv.conf"
cp -a "$PREFIX/etc/hosts" "$OUT/etc/hosts"
chmod +x "$OUT/bin/node"

echo "[5/5] 生成 SHA256SUMS"
( cd "$OUT" && find bin lib etc -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS )
echo "node: $(sha256sum "$OUT/bin/node" | awk '{print $1}')"
echo "完成。产物: $OUT"
echo "验证: cd $OUT && ./bin/node -v"
