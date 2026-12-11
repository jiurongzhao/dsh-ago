#!/usr/bin/env bash
# 打包内嵌 Linux payload（proot + loader + libs + Alpine rootfs）到 app assets。
# 产物：app/src/main/assets/linux-payload.tar.gz
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${WORK_DIR:-$(mktemp -d)}"
TPL=https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20
ALPINE=$TPL/releases/aarch64/alpine-minirootfs-3.20.3-aarch64.tar.gz
TERMUX=https://packages.termux.dev/apt/termux-main
PROOT_DEB=$TERMUX/pool/main/p/proot/proot_5.1.107.105_aarch64.deb
TALLOC_DEB=$TERMUX/pool/main/libt/libtalloc/libtalloc_2.5.0_aarch64.deb
SHMEM_DEB=$TERMUX/pool/main/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb
BB=$TPL/main/aarch64/busybox-static-1.36.1-r31.apk

cd "$WORK"
mkdir -p stage/lib stage/libexec/proot rootfs stage/tmp stage/run
curl -fsSL -o alpine.tar.gz "$ALPINE"
tar -xzf alpine.tar.gz -C rootfs
mkdir -p proot-d talloc-d shmem-d bb-d
for pair in "$PROOT_DEB:proot-d" "$TALLOC_DEB:talloc-d" "$SHMEM_DEB:shmem-d"; do
  url=${pair%:*}; dir=${pair##*:}; f=$(basename "$url")
  curl -fsSL -o "$f" "$url"; (cd "$dir" && ar x "../$f" && tar -xf data.tar.* 2>/dev/null)
done
curl -fsSL -o bb.apk "$BB"; (cd bb-d && tar -xzf ../bb.apk 2>/dev/null)
PREFIXD=proot-d/data/data/com.termux/files/usr
cp "$PREFIXD/bin/proot" stage/proot
cp "$PREFIXD/libexec/proot/loader" "$PREFIXD/libexec/proot/loader32" stage/libexec/proot/
cp talloc-d/data/data/com.termux/files/usr/lib/libtalloc.so.2 stage/lib/
cp shmem-d/data/data/com.termux/files/usr/lib/libandroid-shmem.so stage/lib/
cp bb-d/bin/busybox.static stage/busybox-static
cp -a rootfs stage/rootfs
cp -a "$REPO/app/src/main/assets/runtime.tar.zst" /dev/null 2>/dev/null || true

python3 - "$REPO" "$WORK" <<'PY'
import os,sys
root=os.path.join(sys.argv[2],'stage','rootfs')
for dp,dn,fn in os.walk(root):
    for n in dn+fn:
        p=os.path.join(dp,n)
        if not os.path.islink(p): continue
        t=os.readlink(p)
        if not t.startswith('/'): continue
        target=os.path.join(root,t.lstrip('/'))
        rel=os.path.relpath(target, os.path.dirname(p))
        os.unlink(p); os.symlink(rel,p)
PY
# Alpine 深度优化：国内源 + 预装 node/python/git + /workspace + 精简文档
mkdir -p stage/rootfs/workspace
cat > stage/rootfs/etc/apk/repositories <<REPOS
https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20/main
https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.20/community
REPOS
cat > stage/rootfs/etc/profile.d/dshago.sh <<'PROF'
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/workspace
export LD_PRELOAD=/usr/lib/libjemalloc.so.2
export PS1='\w # '
PROF
python3 "$REPO/scripts/alpine-install.py" stage/rootfs nodejs python3 git jemalloc
rm -rf stage/rootfs/usr/share/doc stage/rootfs/usr/share/man stage/rootfs/var/cache/apk
cp "$REPO/scripts/rootfast.sh" stage/rootfast.sh
cp "$REPO/scripts/rootfast/rootfastd" stage/rootfastd
cp "$REPO/scripts/rootfast/tune.sh" stage/tune.sh
chmod 755 stage/proot stage/busybox-static stage/rootfast.sh stage/rootfastd stage/tune.sh stage/libexec/proot/loader stage/libexec/proot/loader32
tar -czf "$REPO/app/src/main/assets/linux-payload.tar.gz" -C stage proot busybox-static lib libexec rootfs rootfast.sh rootfastd tune.sh run tmp
ls -lh "$REPO/app/src/main/assets/linux-payload.tar.gz"
