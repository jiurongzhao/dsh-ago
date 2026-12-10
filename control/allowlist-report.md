# CONTROL-ALLOWLIST 放宽报告 — ptrace / FUSE 白名单「更宽松」档

> 变更对象：`server/start.js`（仅 `buildPtracePolicy()` 与 `buildFusePolicy()` 两处白名单 + 对应注释）。
> 未改动：`hook.mjs` / `policy.json` / `file-policy.json` / `net-policy.json` / `policy-matrix.json` 等策略配置。
> 结论：ptrace read 全放行（`/`），write 放行 agent 区域 + `/data /sdcard /storage /mnt /tmp /etc /usr /opt /var /run`，
> exec 补齐 `/data /system /apex /usr /sbin /vendor /product`，connect 保持默认 `audit`；FUSE read 全放行、write 同步放宽。
> 不主动加入 `/system /vendor /product /apex`（写侧，系统关键分区由策略层兜底拒绝）。

## 0. 一句话

| 维度 | 变化 |
| --- | --- |
| ptrace read | 加入 `/`（读基本全放行），另补 `/bin /lib /sdcard /storage` |
| ptrace write | 加入 `/data /sdcard /storage /mnt /etc /usr /opt /var /run`；**不加** `/system /vendor /product /apex` |
| ptrace exec | 加入 `/data /system /apex /usr /sbin /vendor /product` |
| ptrace connect | **不变**：默认 `audit`（只审计不拦），本地端口白名单保留，`DSHAGO_PTRACE_CONNECT_MODE=enforce` 可选 |
| FUSE read | 加入 `/`（视图内读全放行） |
| FUSE write | 加入 `/data/user /sdcard /storage /mnt /etc /usr /opt /var /run`；**不加** `/data`（整段）、`/data/data`、`/system /vendor /product /apex` |

## 1. ptrace 白名单 前后表（`buildPtracePolicy`）

### read（读：前缀白名单，`/` 命中即全放行）

| 项 | 前（旧） | 后（新） |
| --- | --- | --- |
| agent 区域 | `RUNTIME_ROOT, DSH_ROOT, DSH_HOME_DIR, DSH_VENDOR, dirname(execPath), os.tmpdir()` | 同左（保留） |
| 系统/运行时 | `/tmp /etc /proc /sys /dev /usr /opt /var /run /system /apex /data /vendor /product /mnt` | 同左（保留） |
| **新增** | — | **`/`（全放行）**、`/bin /lib /sdcard /storage` |

> 说明：`/` 是前缀白名单的最短条目，命中后**所有读意图放行**（`rule:/`）。原具体目录条目保留，
> 仅用于 `--print-config` 与审计日志里可读的「覆盖清单」，不改变判定结果（`/` 已包含全部）。

### write（写：前缀白名单，未命中 ⇒ `EACCES`）

| 项 | 前（旧） | 后（新） |
| --- | --- | --- |
| agent 区域 | `DSH_HOME_DIR, DSH_ROOT, RUNTIME_ROOT, os.tmpdir()` | 同左（保留） |
| 临时/特殊 | `/tmp /dev/null /proc/self` | 同左（保留） |
| **新增** | — | **`/data /sdcard /storage /mnt /etc /usr /opt /var /run`** |
| **刻意不加** | — | `/system /vendor /product /apex`（系统关键分区，策略层兜底拒绝） |

> `/data` 前缀天然覆盖 `/data/local/tmp`、`/data/user`（无需单列）。写侧仍未放行
> `/system /vendor /product /apex`，保证「更宽松但不给系统分区写权限」。

### exec（执行：前缀白名单）

| 项 | 前（旧） | 后（新） |
| --- | --- | --- |
| node/运行时 | `execPath, dirname(execPath), DSH_ROOT, RUNTIME_ROOT` | 同左（保留） |
| 系统 bin | `/system/bin /system/xbin /bin /usr/bin /data/local/tmp` | 同左（保留） |
| **新增** | — | **`/data /system /apex /usr /sbin /vendor /product`** |

> `/data` 覆盖 `/data/local/tmp`、`/system` 覆盖 `/system/bin /system/xbin`、`/usr` 覆盖 `/usr/bin`；
> 新增 `/sbin /apex /vendor /product` 覆盖真机多分区可执行路径。

### connect（网络：默认 audit）

| 项 | 值 |
| --- | --- |
| 默认模式 | `audit`（只审计不拦，**不变**） |
| 本地端口白名单 | 保留 `127.0.0.1 / localhost / [::1]` × `DSH_PORT / PROXY_PORT` |
| 可选收紧 | `DSHAGO_PTRACE_CONNECT_MODE=enforce` 或旧用法 `DSHAGO_PTRACE_CONNECT=<host:port,…>` |

## 2. FUSE 白名单 前后表（`buildFusePolicy`）

### read（视图内读）

| 项 | 前（旧） | 后（新） |
| --- | --- | --- |
| agent 区域 | `backing, RUNTIME_ROOT, controlDir, dshHome, workspace` | 同左（保留） |
| 系统/运行时 | `/tmp /data/local/tmp /proc /dev /system /apex` | 同左（保留） |
| **新增** | — | **`/`（视图内读全放行）** |

### write（视图内写）

| 项 | 前（旧） | 后（新） |
| --- | --- | --- |
| agent 区域 | `backing, RUNTIME_ROOT, controlDir, dshHome, workspace` | 同左（保留） |
| 临时/运行时 | `/tmp /data/local/tmp /proc /dev` | 同左（保留） |
| **新增** | — | **`/data/user /sdcard /storage /mnt /etc /usr /opt /var /run`** |
| **刻意不加** | — | `/data`（整段）、`/data/data`、`/system /vendor /product /apex` |

> 注意：FUSE 白名单是**纯前缀 allowlist（无 deny 列表）**，`/data` 前缀会一并放行 `/data/data`，
> 与「仅 `/system /vendor /product /apex /data/data` 除外」冲突。因此本层 write 采用
> `/data/local/tmp` + `/data/user` 两个**具体子目录**，而不是 `/data` 整段，从而在「更宽松」的同时
> 保持 `/data/data`（其他 App 私有数据）不落入 FUSE 写白名单。`/system /vendor /product /apex`
> 均未加入 write。

## 3. 验证说明

### 3.1 容器验证（本环境 uid=1000、CapEff=0）

| 项 | 结果 |
| --- | --- |
| 语法 | `/opt/node-current/bin/node --check server/start.js` → `SYNTAX_OK` |
| ptrace 层 | 白名单仅为**前缀集合扩写**，判定逻辑未动；既有 `scripts/deep-ptrace.sh selftest/evidence` 全绿结论不变（见 `ptrace-report.md`） |
| FUSE 层 | 本容器无 `CAP_SYS_ADMIN`，`mount(2)` 仍 `EPERM`（见 `fuse-report.md`）；白名单扩写只影响 `buildFusePolicy` 产出的 env，**不改变 mount 探测结论** |
| 打包 | `scripts/pack-runtime.sh --check`（临时 staging + tar 一致性比对，不写 `app/assets`） |

### 3.2 真机验证说明（未执行，待有 root/CAP_SYS_ADMIN 设备）

| 层 | 点亮条件 | 预期日志 |
| --- | --- | --- |
| ptrace | `--selftest` 通过（架构/内核/ptrace 权限均满足） | `[deep] ptrace 白名单：read=… 条 write=… 条 exec=… 条 connect=audit(只审计不拦，白名单 N 条含本地端口 N 条)` |
| FUSE | root=GRANTED + `/dev/fuse` 可读写 + `--probe-mount` `mounted=1` | `[deep] fuse 白名单：read=… 条 write=… 条；审计 …；模式 enforce；关掉它：DSHAGO_FUSE=off` |

> 真机验收点：① `DSHAGO_PTRACE_MODE=enforce` 下 agent 写 `/data` 内文件放行、写 `/system` 被拒
> `EACCES(13)`；② `DSHAGO_FUSE_MODE=enforce` 下视图内 `/data/user` 写放行、`/data/data` 写被拒；③ 读侧
> 由于 `/` 前缀，正常功能路径（loader 回退探测 `/lib/libdl.so` 等）不再出现误拒。

## 4. 变更范围与约束

| 约束 | 状态 |
| --- | --- |
| 只改 `server/start.js` + 本报告 | ✅ 未改 `hook.mjs` / 策略配置 / 其他文件 |
| 不改 vendor / app | ✅ `--check` 不写 `app/assets`，未动 `vendor-current` |
| 不 commit | ✅ 仅工作区改动 |
| 不装真机、不碰 3080/8080 | ✅ 未启动服务、未动端口 |
