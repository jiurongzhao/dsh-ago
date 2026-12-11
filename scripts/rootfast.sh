#!/system/bin/sh
# rootfast: root 下用 chroot 进入 Alpine（零 ptrace）。
# 用法: rootfast.sh <rootfs> [exec args...]；无 args 时进入登录 shell。
R="$1"; shift 2>/dev/null
[ -n "$R" ] && [ -x "$R/bin/sh" ] || { echo "rootfast: bad rootfs: $R" >&2; exit 2; }
mount -t proc proc "$R/proc" 2>/dev/null
mount -t sysfs sysfs "$R/sys" 2>/dev/null
mount --bind /dev "$R/dev" 2>/dev/null
PATHENV=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
if [ $# -gt 0 ]; then
  exec /system/bin/chroot "$R" /usr/bin/env PATH="$PATHENV" "$@"
fi
exec /system/bin/chroot "$R" /usr/bin/env PATH="$PATHENV" /bin/sh -l
