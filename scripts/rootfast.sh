#!/system/bin/sh
# DSH AGO rootfast：root 下把 Alpine rootfs 变成原生 chroot（零 ptrace）。
# 用法: rootfast.sh <rootfs> [command...]  （默认 /bin/sh -l）
R="$1"; shift 2>/dev/null
if [ -z "$R" ] || [ ! -x "$R/bin/sh" ]; then
  echo "rootfast: bad rootfs: $R" >&2; exit 2
fi
mount -t proc proc "$R/proc" 2>/dev/null
mount -t sysfs sysfs "$R/sys" 2>/dev/null
mount --bind /dev "$R/dev" 2>/dev/null
if [ $# -gt 0 ]; then
  exec /system/bin/chroot "$R" /bin/sh -c "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; $*"
fi
exec /system/bin/chroot "$R" /bin/sh -l
