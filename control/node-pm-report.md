# CONTROL-NODEPM 刀 C1 — Node Permission Model 深绑定（实测报告）

> 产物：`scripts/deep-node-pm.sh`（新）+ 本文件（新）。测试脚本与日志在 `/tmp/pm-tests/`（不入库）。
> 本刀**未改任何既有文件**：`server/start.js`、`vendor-*`、`app/`、`docs/`、`control/hook.mjs` 一行未动（`git diff` 里那些改动是并行刀 A/B/C2 的）。
> 口径：所有结论都是本机 **实测**，node 为 `/opt/node26/bin/node` = **v26.14.0**（本机 `PATH` 里没有 node）。
> **一句话结论**：PM 真的能把 DSH 关进白名单——越界读/写、spawn、worker、dlopen、listen 全部 `ERR_ACCESS_DENIED`，而 3083 实例在 PM 下 **boot 到 200**（代理端口首个 200，中位 **3318 ms**，无 PM 基线 2916 ms，**+14%**）。代价是必须装两块垫片（fsync、越界探测降级），而且 **PM 管不住非 Node 子进程**：`bash -c ...` 直接逃逸（见 §4）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 脚本 | `scripts/deep-node-pm.sh`（bash 5.3，零外部依赖；453 行） |
| 启动方式 | `node <PM flags> server/start.js --port 3083 --proxy-port 8083`，**不改 start.js** |
| 子进程继承 | PM 父进程把 PM flags 注入子进程 `NODE_OPTIONS`；start.js spawn 的 dsh 子进程自动带 PM（实测 `/proc/<child>/environ`，§1） |
| PM flags | `--permission` `--permission-audit` `--allow-fs-read/-write=` `--allow-fs-vfs` `--allow-child-process` `--allow-worker` `--allow-addons` `--allow-ffi` `--allow-net` `--allow-inspector` `--allow-wasi` `--allow-openssl-store` |
| 默认白名单 | 读 **29** 条 / 写 **6** 条（`--print-config` 可复现）；仓库与 node 安装目录**只读** |
| 收紧白名单 | `PM_STRICT=1` + `PM_READ=...`：实测读 **7** 条 / 写 **1** 条也能 boot 200（§6.2） |
| 能力位 | 本配置四项全开：`--allow-child-process`（**必须**，否则 start.js 起不来 dsh）`--allow-worker` `--allow-addons` `--allow-net` |
| boot 200 | 代理 `http://127.0.0.1:8083/` → **HTTP 200**；上游 `:3083/` 无 token → 401（活着且在鉴权门后） |
| 开销 | 首个 200：基线 **2916 ms** / 仅垫片 2984 ms / **PM 3318 ms**（中位，各 3 次） |
| 越界拒绝 | 读 `/etc/hostname`、`/root`、`/data/local/tmp/...` 拒；写 `/opt`、写仓库拒；`spawn`/`worker`/`dlopen`/`listen` 在关掉能力位时全部拒（§3、§5.3） |
| 子进程覆盖 | Node 子进程**继承** PM（继续被拒）；**bash 子进程逃逸**（写 `/opt` 成功，文件真的落地）；清掉 `NODE_OPTIONS` 的 Node 孙进程也逃逸（§4） |
| 垫片 | ① fsync no-op ② `@deepseek-ai/*` 的 `existsSync` 越界降级为「不存在」（写进 `$DSH_STATE/pm-fsync-shim.mjs`，不改仓库文件，§5） |
| 已知缺口 | PM 是**进程级**、且只对「继承 NODE_OPTIONS 的 Node 进程」生效；非 Node 子进程与 `--allow-net`（全有全无）是本方案的边界 |

## 1. 机制：为什么不用改 `server/start.js`

`server/start.js` 自己 `spawn()` 出真正的 dsh（`bin.js --profile web ...`）。PM 的实现是「**PM 父进程启动时把 `--permission ...` 追加进子进程的 `NODE_OPTIONS`**」，于是：

```
# 启动器（PM 父进程）：
NODE_OPTIONS="--import <shim>"  node --permission --allow-fs-read=... --allow-child-process --allow-net ... server/start.js --port 3083 --proxy-port 8083
# start.js 之后 spawn 出来的 dsh 子进程（实测 /proc/<pid>/environ）：
NODE_OPTIONS="--import /tmp/.../pm-fsync-shim.mjs --permission --allow-fs-read=... --allow-fs-write=... --allow-child-process --allow-worker --allow-addons --allow-net"
```

实测（`/tmp/pm-tests/evidence/boot200.txt`）：

* 子进程 `NODE_OPTIONS` 含完整 PM flags → 子进程自己也是 PM 进程；
* 父进程（反代）与子进程各自都加载了垫片（日志两轮 `[pm-shim]`）；
* 原有 `NODE_OPTIONS` 是**被追加**而不是被覆盖（垫片 `--import` 排在最前）；
* **不写 `--allow-child-process` 时**：start.js 在 340 ms 内 `DEAD`，`ERR_ACCESS_DENIED permission=ChildProcess resource='/opt/node26/bin/node'`——这就是「子进程必须同样带 PM」的硬门槛。

## 2. 3083 boot 200（实测）

`/tmp/pm-tests/evidence/boot200.txt`：

| 入口 | 结果 |
| --- | --- |
| 反代 `http://127.0.0.1:8083/` | **HTTP 200** |
| 上游 `http://127.0.0.1:3083/`（无 token，裸 curl） | HTTP 401（dsh 鉴权门，说明进程活着、在服务） |
| 上游带 bootstrap token（直连） | 401/303 不定 —— 反代在启动时已把这个一次性 token 换成了自己的会话 cookie（日志：`已由反代持有 dsh 会话 cookie`），所以直连复放它必然是 401 |

启动日志关键行（token 已抹掉）：

```
反向代理已监听 http://127.0.0.1:8083
dsh: warning: 2 entries did not activate            # 非必需插件，不影响可用性
dsh web: http://127.0.0.1:3083/?token=<redacted>
[start] 已由反代持有 dsh 会话 cookie（浏览器无需 cookie）
```

复现：

```bash
cd /home/sfghhb/work/dsh-ago
DSH_HOME=/tmp/deep-node-pm/home-pm scripts/deep-node-pm.sh --log /tmp/pm-tests/boot200.log
# 另开一个 shell：
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8083/     # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3083/     # 401（鉴权门，进程活着）
```

## 3. 越界拒绝矩阵（同一套 PM flags）

`/tmp/pm-tests/evidence/deny-matrix.txt`（`node $(scripts/deep-node-pm.sh --print-flags) /tmp/pm-tests/deny-matrix.mjs`）：

| 探针 | 结果 |
| --- | --- |
| 读 `$REPO/vendor-*/.../dsh/package.json`（白名单内） | ALLOWED 9476B |
| 写 `$DSH_HOME/pm-probe.txt`（白名单内） | ALLOWED |
| 读写 `/tmp/pm-probe-tmp.txt`（白名单内） | ALLOWED |
| 读 `/etc/hostname`（越界） | DENIED `ERR_ACCESS_DENIED permission=FileSystemRead resource="/etc/hostname"` |
| `readdirSync('/root')`（越界） | DENIED `permission=FileSystemRead resource="/root"` |
| `readdirSync('/data/local/tmp/dsh-ago/kernel-cache')`（越界） | DENIED `permission=FileSystemRead` |
| 写 `/opt/pm-probe-outside.txt`（越界） | DENIED `permission=FileSystemWrite`（事后检查：文件**不存在**） |
| 写仓库 `$REPO/pm-probe-should-not-exist.tmp`（仓库只读） | DENIED `permission=FileSystemWrite`（事后检查：文件**不存在**） |
| `execSync('echo hi')`（`--no-allow-child-process`） | DENIED `permission=ChildProcess resource="/bin/sh"` |
| `new Worker(...)`（`--no-allow-worker`） | DENIED `permission=WorkerThreads resource=""` |
| `process.dlopen(...)`（`--no-allow-addons`） | DENIED `ERR_DLOPEN_DISABLED` |
| `net.createServer().listen(0)`（`--no-allow-net`） | DENIED `permission=Net resource=""`（"Use --allow-net"） |

> 后四行（能力位）出处在 `evidence/deny-matrix-nocaps.txt`（`$S --print-flags --no-allow-child-process --no-allow-worker --no-allow-addons --no-allow-net`）；默认配置下这四项是**放行**的（`deny-matrix.txt` 里四行都是 ALLOWED），因为 DSH 自己就要 spawn（dsh 子进程）、load 原生 addon、listen。

> 注意：Node 26 的 PM **也管网络**（`Net`），这是任务书原始 flag 清单里没有的一项。`--allow-net` 是**全有全无**实验特性，没有 host/port 粒度——想给 dsh 只开 `127.0.0.1:3083/8083` 是做不到的。

## 4. 子进程覆盖：Node 管得住，bash 管不住

`/tmp/pm-tests/evidence/subproc.txt`（父进程在 PM 下运行，四条链路）：

| # | 链路 | 结果 |
| --- | --- | --- |
| 1 | PM 父 → `spawn(node, [probe])` | 子进程 `pm=true`，`NODE_OPTIONS` 里带全套 PM flags；写 `/opt` **DENIED**、读 `/etc/hostname` **DENIED** → **Node 子进程继承 PM** |
| 2 | PM 父 → `bash -c ...` | bash **不受限**：写 `/opt/pm-bash-outside.txt` **成功**、读 `/etc/hostname` **成功**；事后非 PM shell 检查：**文件存在** → **非 Node 子进程直接逃逸** |
| 3 | → `bash -c "node probe"`（`NODE_OPTIONS` 原样传递） | 孙进程 `pm=true`，写 `/opt` **DENIED** → 环境变量传下去就还是 PM 进程 |
| 4 | → `bash -c "env -u NODE_OPTIONS node probe"` | 孙进程 `pm=false`，写 `/opt` **成功** → **清掉 `NODE_OPTIONS` 即逃逸** |

事后文件落地核对（`MISSING` = PM 真的挡住了写）：

```
MISSING /opt/pm-probe-outside.txt
MISSING /opt/pm-child-outside.txt
EXISTS  /opt/pm-bash-outside.txt      # bash 逃逸
EXISTS  /opt/pm-grandchild.txt        # env -u NODE_OPTIONS 逃逸
MISSING $REPO/pm-probe-should-not-exist.tmp
```

**结论（回答「子进程是否同样受约束」）**：对 start.js → dsh 这条链路**受约束**（PM 注入 `NODE_OPTIONS`，且没有 `--allow-child-process` 时 spawn 直接被拒）；但只要进程树里出现**非 Node 进程**（bash/sh/tsu/…）或有人**清掉 `NODE_OPTIONS`**，PM 就完全失效。PM 是「自愿加入」的沙箱，不是内核强制边界——真正的越界拦截要靠 seccomp/namespace（刀 A 的 membrane 或后续刀）。

## 5. 三块「不装就起不来」的现实

### 5.1 `fsync` 被 PM 硬禁用（无 flag 可解）

```
Error [ERR_ACCESS_DENIED]: fsync API is disabled when Permission Model is enabled.
    at fsync (node:internal/fs/promises:1694:11)
    at FileHandle.sync (node:internal/fs/promises:235:12)
    at writeAtomic (vendor-0.2.3-alpha.4/node_modules/@deepseek-ai/dsh-storage-json/lib/index.js:31:17)
→ dsh: startup failed: 2 required plugins did not activate     # workspace(required) 起不来
```

`dsh-storage-json.writeAtomic` 的发布协议是「写临时文件 → `fsync` → `rename` → 再 `fsync` 目录」，PM 下**任何 `--allow-*` 都打不开 fsync**（连 `--permission-audit` 也拒）。默认垫片把它降级成 no-op：

* 手法：Node 26 已经**不再导出** `fs.promises.FileHandle`（`fsp.FileHandle` 为 `undefined`），而改写 `fsp.open` 对别的模块里的 ESM named import `import { open } from 'node:fs/promises'` **无效**（实测 `sync-ERR_ACCESS_DENIED`）；唯一有效的路子是「垫片自己 `open()` 一个已在白名单内的只读文件，拿到实例后改它原型上的 `sync`/`datasync`」，实测 `sync-OK`。
* 代价：`writeAtomic` 失去 fsync 持久化保证（进程崩溃/断电可能丢最后一次写）。这是**用可靠性换可用性**，必须知情。

### 5.2 DSH 的「祖先探测」在 PM 下抛错

`dsh-app-boot` 用 `existsSync` 探测祖先目录（`selfReferenceName` 一路探到 `/package.json`；`packageDirFromAnchor` 探 `<每个祖先>/node_modules/<pkg>/package.json`）。PM 下这些越界 `existsSync` **直接抛 `ERR_ACCESS_DENIED`**，而把 `/home/...`、`/` 全放开又会把读收紧毁掉。第二块垫片用 `module.registerHooks` 在内存里把 `@deepseek-ai/*` 模块源码里的裸 `existsSync(` 换成立即降级的 `__pmExists(`：被拒 → 视为「不存在」，并把路径打到 stderr（不静默）。

实测（`--no-seed-probe-dirs`，把此前 seed 的空目录全部移走后）：

```
[pm-shim] existsSync 越界 -> 视为不存在: /package.json (ERR_ACCESS_DENIED)
…（共 382 条降级）
strict2/noseed2 proxy=200 ms=3284/3271
```

结论：**有探测垫片后，祖先 `node_modules` 空目录的 seed 不再是必需项**（脚本仍保留 `--seed-probe-dirs`，默认开，因为它对 `require.resolve` 路径更忠实、也更少依赖垫片）。

### 5.3 负面复现一览（`/tmp/pm-tests/evidence/var-*.txt`）

| 变体 | 结果 | 关键证据 |
| --- | --- | --- |
| `--no-allow-child-process` | `proxy=DEAD ms=340` | `ERR_ACCESS_DENIED permission=ChildProcess resource='/opt/node26/bin/node'` |
| `--no-allow-net` | `proxy=DEAD ms=345` | `permission=Net resource=''` "Use --allow-net" |
| `--no-fsync-shim --no-probe-shim` | `proxy=DEAD ms=4021` | `disabling profile plugin row "web-startup"/"web-runtime"/... : its declared dsh requirements cannot be validated` → `startup failed: 2 required plugins did not activate` |
| `--audit`（`--permission-audit`） | `proxy=200 ms=3328` | **但完全不拦截**：`audit read /etc/hostname: OK`、`audit write /opt: OK`（文件落地）→ audit 只能用来摸足迹，**不能当隔离** |

## 6. PM 白名单的实测坑（脚本就是围着这些写的）

| # | 坑 | 实测/对策 |
| --- | --- | --- |
| 1 | `--allow-fs-read=/不存在的路径` 被**静默丢弃**（不报错不告警） | 白名单里每一条都必须**已存在**；否则等于没写 |
| 2 | 白名单**顺序有语义** | 短路径必须在前：先 `/data/user/0` 后 `/data/user/0/...` 正常；反过来长条目直接失效（连 `realpathSync` 该目录都拒，`resource=/data/user/0`）→ 脚本按路径长度升序输出 |
| 3 | 符号链接**每一段**都要读权限 | `$HOME` 是 `/data/user/0/...`（→ `/data/data`）符号链接，脚本自动把所有白名单路径的符号链接前缀补进读白名单 |
| 4 | 符号链接前缀会**放大**读面 | 补 `/data/user/0` 等于把整棵 `/data/data` 子树纳入（经 `/data/user/0` 访问时）。**建议**：`DSH_HOME`/`DSH_STATE` 放在 `/tmp` 下（本刀就是这么做的），并用 §6.2 的 strict 模式，把 `$HOME` 从读白名单里去掉 |
| 5 | 祖先 `node_modules` 探测 | 见 §5.2（seed 空目录 或 探测垫片） |
| 6 | `fsync` 硬禁用 | 见 §5.1 |
| 7 | PM 也管网络 | 见 §3 注（`--allow-net` 全有全无） |
| 8 | `--permission-audit` ≠ 只告警 | 见 §5.3（越界读**成功**，且没有任何拒绝日志） |

### 6.2 收紧到最小白名单（实测 boot 200）

```bash
cd /home/sfghhb/work/dsh-ago
env DSH_HOME=/tmp/deep-node-pm/home-strict \
    PM_STRICT=1 \
    PM_READ="/home/sfghhb/work/dsh-ago:/opt/node26/bin:/tmp:/proc:/etc/ssl/certs:/system/etc/security/cacerts" \
    PM_WRITE="/tmp" \
    scripts/deep-node-pm.sh --no-seed-probe-dirs
# strict2 proxy=200 ms=3284
# 解析结果（--print-config）：read=7（含启动器自己的 $DSH_STATE）write=1
```

即：**仓库（只读）+ node 安装目录（只读）+ /tmp + /proc + 两个 CA 目录**，就足够 DSH 在 PM 下跑起来；`$HOME`、`/data/user/0`、祖先 `node_modules` 都可以不要（靠探测垫片兜住）。默认配置（29 读 / 6 写）是「省心档」，strict 是「收紧档」。

## 7. 开销（首个 200，各 3 次，`/tmp/pm-tests/evidence/timing.txt`）

| 变体 | 三次 (ms) | 中位 | 相对基线 |
| --- | --- | --- | --- |
| 基线（无 PM、无垫片） | 2905 / 3033 / 2916 | **2916** | — |
| 仅垫片（无 PM flags） | 2935 / 3001 / 2984 | 2984 | +68 ms（+2.3%） |
| **PM + 垫片** | 3261 / 3318 / 3370 | **3318** | **+402 ms（+13.8%）** |

其它单次确认：pm11 3268、final 3324、strict 3284、audit 3328（一致性很好；`pm2=4123` 那种是机器抖动）。开销主要来自 PM 的路径检查与更繁琐的启动期探测（垫片把大量越界探测变成 382 次「试探 + 报告」），**不改变常量级**。

## 8. 主机副作用与清理

本刀在仓库外用 root 权限创建过（都是**空目录**，PM 只接受已存在路径）：

```
/node_modules /home/node_modules /home/sfghhb/node_modules /home/sfghhb/work/node_modules
/opt/node_modules /opt/node26/node_modules /opt/node26/bin/node_modules /opt/node26/lib/node
$HOME/.node_modules $HOME/.node_libraries
/tmp/node_modules /tmp/deep-node-pm/**/node_modules ...
```

越界逃逸取证留下的文件（§4）：`/opt/pm-bash-outside.txt`、`/opt/pm-grandchild.txt`、`/opt/pm-audit-outside.txt`。清理：

```bash
# 只删空目录，非空会因 -d 检查失败而跳过
for d in /node_modules /home/node_modules /home/sfghhb/node_modules /home/sfghhb/work/node_modules \
         /opt/node_modules /opt/node26/node_modules /opt/node26/bin/node_modules /opt/node26/lib/node \
         "$HOME/.node_modules" "$HOME/.node_libraries"; do
  rmdir "$d" 2>/dev/null && echo "removed $d"
done
rm -f /opt/pm-bash-outside.txt /opt/pm-grandchild.txt /opt/pm-audit-outside.txt
rm -rf /tmp/pm-tests /tmp/deep-node-pm        # 测试脚本/DSH 家目录（可选）
```

**仓库里只有两个新增文件**（`scripts/deep-node-pm.sh`、`control/node-pm-report.md`），未 commit，未改任何既有文件。

## 9. 复现清单

```bash
cd /home/sfghhb/work/dsh-ago
S=scripts/deep-node-pm.sh

$S --print-config                       # 解析后的白名单/能力位/完整命令行（JSON）
$S --print-flags                        # 只打印 PM flags（每行一个）
$S --dry-run                            # 看真正会执行什么

# 越界矩阵 / 子进程覆盖（用同一套 flags 喂探针）
/opt/node26/bin/node $($S --print-flags) /tmp/pm-tests/deny-matrix.mjs
/opt/node26/bin/node $($S --print-flags) /tmp/pm-tests/subproc-parent.mjs

# 全量取证（拒绝矩阵 + boot200 + 子进程 + 5 个负变体 + 开销）
bash /tmp/pm-tests/run-evidence.sh
```

> 测试脚本：`/tmp/pm-tests/boot-once.sh`（起一次实例、轮询代理端口、打印 `<label> proxy=<code> ms=<ms>` 后整组 kill）、`deny-matrix.mjs`、`subproc-parent.mjs`、`run-evidence.sh`；证据在 `/tmp/pm-tests/evidence/*.txt`。

## 10. 结论

1. **可行**：不改 `server/start.js`，用包装器就能让 DSH 在 Node PM 下 boot 200（3083 实例），越界读/写/spawn/worker/addon 全部被拒；开销 +14%（中位 3318 ms vs 2916 ms）。
2. **必须知情**：fsync 垫片把 `writeAtomic` 的持久化保证拿掉；探测垫片把 DSH 的越界探测降级为「不存在」（都打在 stderr，不静默）。
3. **边界**：PM 只约束「继承 `NODE_OPTIONS` 的 Node 进程」。非 Node 子进程（bash）与清掉 `NODE_OPTIONS` 的 Node 进程**完全逃逸**；`--allow-net` 粒度是全有全无。要真隔离非 Node 子进程，需要 seccomp/namespace 层（与刀 A 的 membrane / 后续刀配合）。
4. **收紧**：想只给最小面，用 `PM_STRICT=1` + 显式 `PM_READ/PM_WRITE`（实测 7 读 / 1 写即可 boot 200），并把 `DSH_HOME`/`DSH_STATE` 放到 `/tmp`，避免 `$HOME` 的符号链接前缀把 `/data/data` 整棵子树带进读白名单。
5. `--permission-audit` 只能摸足迹，**不能**当拦截用（实测越界读写照样成功）。
