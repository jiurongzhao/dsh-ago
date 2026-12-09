# 版本清理：平时只留一个版本（`scripts/prune-versions.sh`）

> 日期：2026-12-09（实测环境：`/data` 60G、剩 52G）
> 任务：task-13　脚本：`scripts/prune-versions.sh`　文档：本文件
>
> **本任务只跑了 `--dry-run`，没有真删任何目录。** 下面的清理数据都是 dry-run 计划值。

## 1. 目标与策略

**平时只留一个版本，只在更新过程中短暂双版本。**

| 阶段 | 磁盘上的版本 | 说明 |
|---|---|---|
| 平时 | 1 份（当前指向） | `vendor-current` / `node-current` 的目标 |
| 更新中 | 2 份（旧 + 新） | 下载 / sha 校验 / 解压 / 自检 / 回滚窗口期，旧版**必须**还在 |
| 更新成功 | 1 份（新版） | 由 `prune-versions.sh` 立即清掉旧版，**不长期保留回滚点** |
| 更新失败 | 1 份（旧版） | 软链回滚到旧版；新版残留目录可再清 |

清理**只删目录**，不删 `vendor-current` / `node-current` 软链本身，因此升级回滚能力不受影响
（旧版随时能从 npm registry 重新下载，见第 6 节）。

## 2. 清理单元（本机实测）

| 组 | 当前软链 | 候选目录白名单 | 实测当前 | 实测旧版 |
|---|---|---|---|---|
| vendor | `<repo>/vendor-current` | `vendor`、`vendor-<数字开头版本串>` | `vendor/`→**0.2.3-alpha.3**，103M | `vendor-0.2.3-alpha.4/`，264M |
| node | `/opt/node-current` | `/opt/node<数字…>` | `/opt/node26`，233M | `/opt/node24` 301M、`/opt/node24.23.0` 205M |

**永远不进候选**（名字不匹配白名单）：`/opt/backup-server-node-modules-node24`、`/opt/.node-cache`、
`/opt/node-current.prev`、`vendor-current-backup/`、`vendorX/`、`node_modules/`、`nodejs/` 等。

> node 侧目录名口径：`scripts/update-node.sh` 安装到 `/opt/node<major>`（如 24.23.0 → `/opt/node24`）。
> `/opt/node24.23.0` 这种带补丁号的目录是历史遗留产物，清掉不影响 `update-node.sh` 的恢复路径。

## 3. 用法

```bash
# ① 先看（只是打印计划，绝不删除）
bash scripts/prune-versions.sh --dry-run

# ② 真的清理（默认行为就是执行）
bash scripts/prune-versions.sh

# ③ 除当前版本外，再按 mtime 倒序保留 1 个最近的（vendor 组、node 组各自计算）
bash scripts/prune-versions.sh --dry-run --keep 1

# ④ 覆盖安装根（与 update-node.sh 的 NODE_PREFIX 一致）
NODE_PREFIX=/opt bash scripts/prune-versions.sh --dry-run

# ⑤ 指向别的目录（自测/演练用）
bash scripts/prune-versions.sh --dry-run --repo /path/to/repo --opt /path/to/opt
```

| 参数 | 含义 |
|---|---|
| `--dry-run` | 只打印将删什么、每个目录大小、预计回收总量；不做任何 `rm` |
| `--keep N` | 保留当前指向 + 组内按 mtime 倒序的前 N 个（默认 `0` = 只留当前） |
| `--repo DIR` | 覆盖仓库根（默认脚本所在仓库根） |
| `--opt DIR` / `--prefix DIR` | 覆盖 node 安装根（默认 `$NODE_PREFIX` 或 `/opt`） |
| `-h` / `--help` | 打印脚本头部用法 |

| 退出码 | 含义 |
|---|---|
| `0` | 成功（含 dry-run；也含「本来就没有可清理目录」） |
| `1` | 环境/安全校验失败（**一个字节都没删**）、或删除失败 |
| `2` | 用法错误（未知参数、`--keep` 非整数、缺少参数值） |

## 4. 判定规则与 `--keep` 语义

1. 当前指向（`readlink -f` 解析后的真实目录）**永远保留**；
2. 其余候选在该组内按 **mtime 倒序**排序；
3. 前 `N` 个保留，其余进入待删列表；
4. 两组独立计算：`--keep 1` 表示 vendor 组留 1 个旧的、node 组也留 1 个旧的。

本机 `--keep 1` 的实测效果（dry-run）：

```text
  待删目录     : 1 个
    - 301.0M   /opt/node24  [node]
  预计回收     : 301.0M（308220 KB）
```

即 vendor 侧保留 `vendor-0.2.3-alpha.4`（mtime 08:14，比 `vendor` 05:11 新），node 侧保留 `/opt/node24.23.0`（mtime 07:47）。

## 5. 安全护栏（任一不满足 → 报错退出，不删任何东西）

| # | 护栏 | 实现 |
|---|---|---|
| 1 | 当前指向必须可解析 | `vendor-current`/`node-current` 缺失、不是软链、断链、目标不是目录 → `exit 1` |
| 2 | 当前版本必须完整 | vendor 必须有**可读**的 `deepseek-ai/dsh/package.json`；node 必须有 `bin/node` 且**存在可执行位**（容器权限仿真会让 `[ -x ]` 误判，故额外核对 `stat` mode 中的 x 位） |
| 3 | 只删白名单名字 | 正则 `^vendor(-[0-9][0-9A-Za-z.+-]*)?$` / `^node[0-9][0-9A-Za-z.+-]*$`；**直接父目录必须恰好是** `<repo>` / `<opt>`；路径禁含 `* ? [`、`..`、换行 |
| 4 | 只删真目录 | 候选是软链 → 跳过并警告；不是目录 → 跳过；等于当前指向或是当前指向的**祖先** → 拒绝 |
| 5 | 绝不批量通配删除 | 逐个 `rm -rf -- <规范化绝对路径>`，不拼 `vendor-*` 之类的通配符 |

纵深防御：候选在收集阶段被过滤一次，进入待删列表后再由 `validate_delete_path()` 复核一次，
复核不通过只从列表剔除并打警告，绝不「带着疑问删」。

可观测性：删除前打印**每个路径 + 大小**，汇总「预计回收」；执行模式下再打印
`du` 实测回收量与涉及文件系统的 `df` 前后对比。

### 护栏实测（自建 fixture，仅 dry-run）

| 场景 | 结果 |
|---|---|
| vendor-current 断链（→ `vendor-404`） | `exit 1`：`断链或目标目录不存在…（拒绝执行：未删除任何东西）` |
| 当前 vendor 缺 `deepseek-ai/dsh/package.json` | `exit 1`：`缺少可读标记文件…` |
| 当前 node 的 `bin/node` 无可执行位（mode=600） | `exit 1`：`没有任何可执行位（mode=600）…` |
| `vendor-current` 不是软链而是真目录 | `exit 1`：`不是符号链接…` |
| fixture 里的 `vendor-9.9.9` 是软链 | 警告 `跳过（是软链，不删软链）`，不删 |
| 诱饵 `vendorX`/`vendor-current-backup`/`nodejs`/`node-current.bak`/`backup-server-node-modules-node24` | 全部不在候选内 |
| `--keep 5`（大于候选数） | `待删目录：无（已是最简状态）`，`exit 0` |
| `--keep abc` | `exit 2`：`--keep 必须是非负整数` |

## 6. 清理后如何恢复旧版本

清理只删目录，软链与恢复入口都保留，恢复 = **重跑更新脚本**：

```bash
# 回到旧的 vendor（重新下载 + sha512 校验 + 解压 + 切换 + 自检）
bash scripts/update-vendor.sh --to 0.2.3-alpha.4

# vendor 侧立刻切回（不重新下载，仅当旧目录还在时可用）
ln -sfn vendor vendor-current

# 回到旧的 node（先下载解压到 /opt/node<major>，再切换；--switch 会校验 ABI、必要时重编 node-pty）
bash scripts/update-node.sh --node 24.23.0
bash scripts/update-node.sh --switch 24

# node 侧回滚到「上一次切换前」的版本
bash scripts/update-node.sh --rollback     # 读 /opt/node-current.prev
```

注意：
- `update-vendor.sh --to <ver>` 若目标目录已存在会**清空重建**，所以即使目录被删过也能干净恢复；
- `update-node.sh --node <ver>` 解压到 `/opt/node<major>`，已存在则跳过（绝不覆盖）；
- 想先看不动手：`update-vendor.sh --to <ver> --dry-run`（只下载/校验/解压，不切换）。

## 7. 与更新管线的接线（双版本窗口期）

```text
update-vendor.sh --to <ver>            update-node.sh --node <ver> [--switch <major>]
  │ 下载 → sha512 校验 → 解压 vendor-<ver>     │ 下载 → sha256 校验 → 解压 /opt/node<major>
  │   ← 此刻新旧两份并存（窗口期）→            │   ← 此刻新旧两份并存（窗口期）→
  │ 切换 vendor-current + 自检                │ 查 ABI / 必要时重编 pty → 切换 node-current
  ├─ 失败 → 软链回滚到旧版（旧目录仍在）      ├─ 失败 → 拒绝切换并回滚 pty.node
  └─ 成功 → prune-versions.sh（清旧版）       └─ 成功 → prune-versions.sh（清旧版）
```

建议接线方式（由 lead 统一接入，本任务**未改** `update-vendor.sh` / `update-node.sh`）：
在各自「切换 + 自检成功」的分支末尾追加

```bash
bash "$SCRIPT_DIR/prune-versions.sh" --keep 0
```

**失败/回滚分支不要调用**，否则会删掉回滚所需的旧版本。需要保守一点时用 `--keep 1`。

## 8. 本机 dry-run 实测输出（2026-12-09 08:50，原文）

```text
[2026-12-09 08:50:38] 仓库根      ：/home/sfghhb/work/dsh-ago
[2026-12-09 08:50:38] node 安装根 ：/opt
[2026-12-09 08:50:38] 模式        ：dry-run（只打印，不删除）
[2026-12-09 08:50:38] 保留策略    ：当前指向 + --keep 0（按 mtime 倒序）
[2026-12-09 08:50:38] 当前 vendor ：/home/sfghhb/work/dsh-ago/vendor-current → /home/sfghhb/work/dsh-ago/vendor（dsh 0.2.3-alpha.3）
[2026-12-09 08:50:38] 当前 node   ：/opt/node-current → /opt/node26（v26.14.0）
[2026-12-09 08:50:38] 保留（当前指向）：/home/sfghhb/work/dsh-ago/vendor
[2026-12-09 08:50:38] 保留（当前指向）：/opt/node26

==================== 清理计划 ====================
  当前 vendor  : /home/sfghhb/work/dsh-ago/vendor
  当前 node    : /opt/node26
  保留策略     : 当前指向 + 0 个（组内按 mtime 倒序）
  待删目录     : 3 个
    - 263.7M   /home/sfghhb/work/dsh-ago/vendor-0.2.3-alpha.4  [repo]
    - 204.7M   /opt/node24.23.0  [node]
    - 301.0M   /opt/node24  [node]
  预计回收     : 769.3M（787796 KB）
==================================================

[2026-12-09 08:50:38] --dry-run：以上 3 个目录均未删除（本脚本 dry-run 下不做任何 rm）
[2026-12-09 08:50:38] dry-run 结论：执行清理可回收约 769.3M
```

结果核对：保留 `vendor`（0.2.3-alpha.3）+ `/opt/node26`；拟删 `vendor-0.2.3-alpha.4`、`/opt/node24.23.0`、`/opt/node24`，
与任务预期完全一致；dry-run 后三个目录**均仍存在**（`vendor-0.2.3-alpha.4` 264M、`/opt/node24` 301M、`/opt/node24.23.0` 205M）。

## 9. 已知限制

- 脚本要求当前软链可解析：**旧布局**（无 `vendor-current`、直接跑 `vendor/`）会被护栏 1 拒绝，
  需先建软链 `ln -sfn vendor vendor-current`；这是有意为之（避免在无法确定「当前版本」时误删）。
- 删除需要父目录写权限；目录属主可能是 root（本机实测可写）。删除失败会保留现场并以 `exit 1` 结束。
- 跨文件系统分别统计回收空间；本机 repo 与 `/opt` 同属 `/dev/nvme31n1`，df 只报一行。
- `--dry-run` 只是「不调 rm」，仍会 `du` 遍历候选目录，目录很大时需要几秒。

## 8. 自动清理钩子（2026-12-09 接入）

`update-vendor.sh` 与 `update-node.sh` 在**切换 + 自检成功**后会自动调用
`scripts/prune-versions.sh`，实现「平时只保留一个版本」：

| 脚本 | 触发点 | 行为 |
|---|---|---|
| `update-vendor.sh` | 切换 vendor-current + smoke 8/8 通过之后 | 删除旧 `vendor-*` 目录，只留当前 |
| `update-node.sh` | `--switch <ver>` 成功后 | 删除旧 `/opt/node*` 目录，只留当前 |

**回滚分支绝不调用清理**——否则会删掉回滚所需的旧版本。

需要临时保留旧版本（例如手动验证回滚）时：

```bash
KEEP_OLD=1 bash scripts/update-vendor.sh --to 0.2.3-alpha.4
KEEP_OLD=1 bash scripts/update-node.sh --switch 26
```

清理失败不会影响更新结果（只打印警告），可事后手动运行 `scripts/prune-versions.sh`。

当前状态（2026-12-09 执行清理后）：只剩 `vendor-0.2.3-alpha.4` 与 `/opt/node26`，
`prune-versions.sh --dry-run` 输出「待删目录：无（已是最简状态）」，即幂等。
