# 终端体验调优报告（task-27）

> 范围：只调 **配置**，不改官方代码、不改 vendor/、不改 app/。所有数字由
> `scripts/term-bench.sh` 在真实环境实测产出（可复现），无法实测的项目明确标注。
>
> 环境：Cortex 容器，aarch64 glibc，Linux 5.10，16 核，8GB；DSH `0.2.3-alpha.3`；
> node v26.14.0；`TERM=dumb`、`COLORTERM=truecolor`、`LANG=C.UTF-8`。

---

## 0. 先讲清楚「实际生效的终端后端」——这决定了哪些配置有用

排查 `dsh --profile web --dump-default-config` 和 vendor 源码后，当前 web profile 的终端形态是：

| 用途 | 插件 / 后端 | 是否可调（改配置） |
|---|---|---|
| 模型 **非持久** bash 工具（默认 `cordis` preset 的 `tool-bash`） | `@deepseek-ai/dsh-tool-bash`（每次新 shell） | 否，非 PTY 后端 |
| 模型 **持久** bash 工具（`minimal` preset 的 `persistent-bash`） | `@deepseek-ai/dsh-terminal`(pty) + **`@deepseek-ai/dsh-terminal-bash`** | **是（本报告调优目标）** |
| 侧栏用户终端（前端 `@xterm/xterm`） | `@deepseek-ai/dsh-api-terminal-controller`（经 subprocess 直接 spawn） | 否，走 terminal-controller 的 Config，非 terminal-bash |
| `dsh-terminal-panel`（实验 bundle） | 未加载 | **不在 profile，无效** |

**结论：** `dsh-terminal-bash` 是持久终端（`persistent-bash` 工具）的 PTY 后端，位于
agent preset **`minimal`** 的 `persistent-shell` 组里（`preset-minimal → config.plugins →
persistent-shell → terminal-bash`）。默认选中的 `cordis` preset 用的是非持久的 `tool-bash`，
不是它。因此本报告的配置调优作用于「启用 minimal preset 的持久 shell」，而 PTY 层的基准
数字（第 1 节）对任何终端后端都成立。

---

## 1. 实测基准（`scripts/term-bench.sh`，~10s 可复现）

| 指标 | 测法 | 结果 |
|---|---|---|
| Shell 启动（登录 shell `bash -l -i`） | ×20 中位数 | **≈27 ms** |
| Shell 启动（`--noprofile --norc -i`，DSH 默认） | ×20 中位数 | **≈7 ms** |
| Shell 启动（plain `bash -c`） | ×20 中位数 | ≈7 ms |
| PTY 首字节延迟（spawn→第一块输出） | ×20 中位数 | **≈3.5 ms** |
| PTY 命令往返（物理下限） | ×20 中位数 | **≈3.5 ms** |
| PTY 吞吐（`head -c 20M /dev/zero \| base64`，3 次平均） | 28.7 MB / ~610–650 ms | **≈42–45 MB/s** |
| 命令完成检测延迟（模拟 readiness 轮询，×20 中位数） | poll=50/20/10ms | 101 / 41 / 21 ms（≈ 2×pollMs） |

> 注：shell 启动与吞吐两项在多次运行间有 ±1ms / ±3MB/s 的波动，上表取代表值。

要点：

- **登录 shell 比精简 shell 慢 4 倍左右**（≈27 vs ≈7ms），差在 `/etc/profile` +
  `~/.profile` + `~/.bashrc` 的加载。DSH 默认 `shellArgs: ['--noprofile','--norc','-i']`
  已经是精简启动，**保持不动**即可，不要去 `-l` 或去掉 `--norc`。
- **首字节 / 往返 ≈3.5ms** 是 Linux PTY 内核复制 + termios 处理的物理下限量级
  （[pty(7)](https://man7.org/linux/man-pages/man7/pty.7.html)），已经很快，无需也不能靠配置再压。
- **吞吐 ≈42–45MB/s** 由生产者（`head`+`base64`）决定，读端批量读（`maxReadBytes=256KB`）不构成瓶颈。

---

## 2. 配置调优（target：`dsh-terminal-bash`）

### 2.1 采纳项（写入 `configs/dsh-terminal-tuned.yml`）

| 字段 | 改前 | 改后 | 依据 / 收益 |
|---|---|---|---|
| `shellArgs` | `['--noprofile','--norc','-i']`（默认） | 不变 | 实测 login ≈27ms vs norc ≈7ms，保持精简启动 |
| `pollIntervalMs` | 50 | **20** | 命令完成检测 ≈2×pollMs，实测 101ms→41ms，每条命令省 ~60ms；代价是前台探测频率翻倍（20ms 仍低开销） |
| `idleSilenceMs` | 3000 | **1000** | 「无输出即完成」兜底（inferred_idle）提前 2s 返回 |
| `scrollbackLines` | 10000 | **3000** | 每会话逻辑行缓冲减 70% |
| `scrollbackMaxBytes` | 4MB | **1MB** | 每会话最多少留 ~3MB，多会话并发内存下降 |
| `maxReadBytes` | 262144 | 不变 | 吞吐 45MB/s 由生产者决定，读批大小不改吞吐 |
| `handoffGraceMs` / `promptTailGraceMs` | 500 / 0 | 不变 | 满足 `handoffGraceMs ≥ pollIntervalMs` 约束 |
| `timeoutMs` | 300000（preset 已给） | 不变 | 长命令不误杀 |

### 2.2 落地方式（重要，已实测踩坑）

`terminal-bash` 藏在 preset 里，**顶层直接 `- id: terminal-bash` 打 patch 会报
`entry "terminal-bash" not found`**。官方 patch 方言（`compositions.md` /
`composition-reference.md`）规定：`config` 是**整体替换、绝不深合并**。因此正确写法是
**按 `preset-minimal` 整体重述**（`id` + 完整 `plugins` 清单，只改 `terminal-bash` 的 config）：

```yaml
- id: preset-minimal
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: minimal
    order: 3
    plugins:
      # persona / tool-fs / compaction / persistent-shell 完整清单……
      - id: terminal-bash
        config:
          pollIntervalMs: 20
          idleSilenceMs: 1000
          scrollbackLines: 3000
          scrollbackMaxBytes: 1048576
          timeoutMs: 300000
```

完整片段见 [`configs/dsh-terminal-tuned.yml`](/home/sfghhb/work/dsh-ago/configs/dsh-terminal-tuned.yml)。

已实测验证：

- 只给 `config.plugins`（漏掉 `id`）→ 启动报 `ValidationError: $.id missing required value`，preset 激活失败。
- 按上述整体重述 → 第二实例（独立 `DSH_HOME`，不同端口）干净启动，无 warning / 无「did not activate」。

### 2.3 未采用（含原因）

| 方案 | 为什么不采用 |
|---|---|
| **Mosh 式预测回显 / 本地回显**（[Mosh, USENIX ATC 2012](https://www.usenix.org/conference/atc12/technical-sessions/presentation/winstein)） | 能大幅降「体感输入延迟」，但要改官方 `dsh-terminal-bash`/前端回显逻辑，超出「只改配置」的硬约束 |
| **xterm.js WebGL 渲染器**（`@xterm/addon-webgl`） | 侧栏前端已用 xterm.js（DOM/canvas 渲染），切 WebGL 需改官方前端代码；且本容器无 GPU/无 GUI，无法测出真实帧率收益 |
| **`dsh-terminal-panel` 各项调优**（promptSilenceMs / probeIntervalMs 等） | 该实验 bundle 不在当前 profile，字段对当前实例无效 |
| **把 `TERM` 改成 256 色** | `dsh-terminal-bash` 的 `childEnvironment()` 硬编码 `TERM='dumb'`（官方代码），配置改不了 |

---

## 3. 真机应用方式

1. **先在第二实例验证**（不动运行中的 DSH）：
   ```bash
   cp -r "$DSH_HOME/profiles" /tmp/dsh-validate/profiles
   dsh --profile web --dump-config --patch ./configs/dsh-terminal-tuned.yml   # 无 not found / 无 error
   DSH_HOME=/tmp/dsh-validate dsh web --port 17171 --host 127.0.0.1 --no-open  # 干净启动，无「did not activate」
   ```
2. **固化**：把 `configs/dsh-terminal-tuned.yml` 里那一整条 `- id: preset-minimal ...`
   追加进 `$DSH_HOME/profiles/web/cordis.patch.yml`（顶层数组）。
3. **重启 DSH** 生效（preset 修订是启动时激活；已存在的会话沿用旧修订，需新会话验证）。

---

## 4. 未验证项（如实说明）

| 项 | 说明 |
|---|---|
| `pollIntervalMs=20` 的**端到端**收益 | 延迟数字来自基准脚本的 readiness 轮询模拟，非真实 agent 会话逐条命令的端到端计时（需要真 LLM 会话，未做） |
| `scrollback` 内存节省的确切字节 | 3MB 是「4MB→1MB 上限差」的上界估算，非多会话下的实测 RSS 对比 |
| 渲染帧率（DOM/canvas/WebGL） | 本容器无 GPU、无 GUI，测不出渲染器差异，故 WebGL 未采用且未给帧率数字 |
| 登录 shell 慢 4 倍的**真机**复现 | ≈27/≈7ms 是本容器实测；真机 Cortex 的 profile/rc 文件内容不同，数值会变，但「精简启动更快」的结论方向不变 |

---

## 5. 交付物

- [`scripts/term-bench.sh`](/home/sfghhb/work/dsh-ago/scripts/term-bench.sh) —— 基准脚本（第 1 节数字的产出者）
- [`configs/dsh-terminal-tuned.yml`](/home/sfghhb/work/dsh-ago/configs/dsh-terminal-tuned.yml) —— 可直接粘进 profile 的调优 patch（整体重述 `preset-minimal`）
- 本报告
