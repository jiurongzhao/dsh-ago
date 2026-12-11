#!/system/bin/sh
# DSH AGO rootfast 底层调优（root，尽力而为；全部可回滚）
R="$1"            # rootfs
SELF="$2"         # 本进程/daemon pid
UID_TARGET="${3:-10104}"
log() { echo "[tune] $*"; }

# 1) tmpfs /tmp（减少 rootfs 写放大）
if mount -t tmpfs -o size=512m,mode=1777 tmpfs "$R/tmp" 2>/dev/null; then
  log "tmpfs /tmp ok"
else
  log "tmpfs /tmp skipped"
fi

# 2) /dev bind 加 noatime（remount）
mount -o remount,bind,noatime "$R/dev" 2>/dev/null && log "dev noatime ok" || log "dev noatime skipped"

# 3) cgroup v1：内存/CPU/IO 限定我们自己的进程组
for cg in memory cpu blkio cpuset pids; do
  [ -d /sys/fs/cgroup/$cg ] && mkdir -p /sys/fs/cgroup/$cg/dshago 2>/dev/null
done
# 内存：硬限 6G，软限 4G（不抢整机）
[ -d /sys/fs/cgroup/memory/dshago ] && {
  echo 6442450944 > /sys/fs/cgroup/memory/dshago/memory.limit_in_bytes 2>/dev/null
  echo 4294967296 > /sys/fs/cgroup/memory/dshago/memory.soft_limit_in_bytes 2>/dev/null
  echo "$SELF" > /sys/fs/cgroup/memory/dshago/tasks 2>/dev/null
}
# CPU：权重 1024（默认 1024，给足）
[ -d /sys/fs/cgroup/cpu/dshago ] && {
  echo 1024 > /sys/fs/cgroup/cpu/dshago/cpu.shares 2>/dev/null
  echo "$SELF" > /sys/fs/cgroup/cpu/dshago/tasks 2>/dev/null
}
# IO：权重 800（默认 500 左右，提高）
[ -d /sys/fs/cgroup/blkio/dshago ] && {
  echo 800 > /sys/fs/cgroup/blkio/dshago/blkio.weight 2>/dev/null
  echo "$SELF" > /sys/fs/cgroup/blkio/dshago/tasks 2>/dev/null
}
# pids 限 4096
[ -d /sys/fs/cgroup/pids/dshago ] && {
  echo 4096 > /sys/fs/cgroup/pids/dshago/pids.max 2>/dev/null
  echo "$SELF" > /sys/fs/cgroup/pids/dshago/tasks 2>/dev/null
}
log "cgroup done (self=$SELF)"

# 4) IO read_ahead（仅本地 NVMe/块设备；可回滚）
for dev in /sys/block/nvme*/queue/read_ahead_kb /sys/block/sd*/queue/read_ahead_kb; do
  [ -f "$dev" ] || continue
  cur=$(cat "$dev" 2>/dev/null)
  case "$dev" in
    *read_ahead_kb) echo 512 > "$dev" 2>/dev/null && log "read_ahead $dev: $cur -> 512" ;;
  esac
done

# 5) 内存回收倾向：只在暂存环境调，可回滚
if [ -w /proc/sys/vm/vfs_cache_pressure ]; then
  old=$(cat /proc/sys/vm/vfs_cache_pressure 2>/dev/null)
  echo 50 > /proc/sys/vm/vfs_cache_pressure 2>/dev/null && log "vfs_cache_pressure $old -> 50"
fi
log "done"
