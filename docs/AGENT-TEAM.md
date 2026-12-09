# 子智能体（Agent Teams）实战手册

> 本文记录本项目用 Agent Teams 的真实经验：怎么派活、怎么失败、怎么验收。
> 适用：接手者要继续用子智能体推进本项目时。

## 0. 一句话

**子智能体擅长「有明确文件边界的实现」，不擅长「长调研 + 大实现混在一起」——而失败的主要原因是上下文耗尽。**

---

## 1. 本项目实测的成功率

| 类型 | 成功率 | 例子 |
|---|---|---|
| **写独立新文件**（脚本/文档/插件） | ~90% | term-tune、extractor-perf、final-clean、seccomp-shim |
| **改少量既有文件**（1–4 个） | ~70% | warm-start、onboarding、permission-gate |
| **长调研 + 大实现混合** | ~30% | inc-update（调研完没写代码）、npm-updater（同）、android-app（零产出） |
| **需要跨多文件保持一致** | ~40% | 早期 Android 骨架（耗尽上下文，由 lead 接手） |

**规律：任务越「单一目标 + 明确写范围 + 明确验收」，成功率越高。**

---

## 2. 派活模板（照抄）

```
你是 Agent Teams 成员，工作目录 /home/sfghhb/work/dsh-ago。

第一步：team_task_get({task_id:"task-N"}) → team_task_update({task_id:"task-N",
  expected_revision:<rev>, action:"claim"}) → 完成后 action:"complete"。

按 task-N <一句话目标>。

环境事实（已实测，直接用，不要重查）：
- <关键路径/端口/命令>
- <已知坑：curl -o 被吞、& 进程随调用结束被杀、别 kill 当前 DSH>
- <其他 agent 正在改哪些文件 → 你不要碰>

硬性：只写 <写范围>；不改 vendor/app（除非明确授权）；
所有输出真实（失败照抄，不许编造）；写完回复：<3–5 条具体结论>。
```

**四个必备元素**：① 认领任务 ② 环境事实 ③ 写范围隔离 ④ 真实输出要求。

---

## 3. 五条经验（都是踩过的坑）

### ① 写范围必须互斥

```
坏例子：三个 agent 同时改 app/
好例子：agent A 改 InitActivity/MainActivity；
       agent B 只改 TarGzExtractor.kt；
       agent C 只改 RuntimeUpdater.kt
```

**共享目录（scripts/、docs/）也会冲突**——给出具体文件名，不要给目录。

### ② 调研和实现必须拆成两个 agent

实测：`npm-updater` 花光上下文读完 registry 数据后**没写一行代码**就结束了。

```
错：一个 agent 先调研再实现
对：agent1 只调研（产出文档/数据）→ agent2 只实现（有明确输入）
```

### ③ 任务描述里写死「已知事实」

```
不要写：「去查一下 npm registry 有多少包」
要写：「实测 381 个包 / 438.6 MiB；并行 8 只快 1.01× → 砍并行」
```

**否则它会重复你昨天的调研，浪费一半上下文。**

### ④ 验收标准必须是「可核对的数字或文件」

```
好：贴 sha256、贴 logcat 片段、贴 readelf 输出、贴 curl 返回码
坏：说「已完成」「没问题」
```

**本项目所有 commit message 里的数字，都是这样核对出来的。**

### ⑤ 失败后先 `release` 任务，再重新派

```
agent 耗尽上下文 → 任务停在 in_progress → 后续 agent claim 不了
解法：team_task_update({action:"release"}) → 换个 agent 重新 claim
```

---

## 4. 本项目子智能体清单（供参考）

| Agent | 任务 | 结果 |
|---|---|---|
| android-app | Android 骨架 | ❌ 耗尽上下文，lead 接手 |
| node-server | 反代 + PTY | ✅ |
| scripts-docs | 脚本与文档 | ✅ |
| toolchain | 本机工具链实测 | ✅ |
| kernel-options | 内核方案调研 | ✅ |
| manual-apk | 手工打包（绕 Gradle） | ✅ |
| updater | vendor 自更新 | ✅ |
| node-upgrade | node 26.14.0 | ✅ |
| node-pipeline | node 更新管线 | ✅ |
| kernel-updater | 内核清单更新 | ✅ |
| vendor-deps | --with-deps | ✅ |
| update-status | 启动检查三线 | ✅ |
| prune | 单版本清理 | ✅ |
| term-perf | 终端性能（后废弃） | ✅ |
| permission-gate | 权限层 | ✅ |
| first-run | 首启自动初始化 | ✅ |
| bionic-node | bionic node 获取 | ✅ |
| tar-packer | 零损失 tar.gz | ✅ |
| runtime-updater | App 内更新 | ✅（2026-12-09 真机 e2e，见 RUNTIME-UPDATE.md） |
| onboarding / login-home / no-login | 登录页（后被删除） | ✅（方向废弃） |
| official-term | 改用官方终端 | ✅ |
| self-contained | targetSdk 28 + bionic | ✅（定位阻断点） |
| term-tune | 终端调优 | ✅ |
| extractor-perf | 解压器优化 | ✅ |
| final-clean | 产物重建 + 文案清理 | ✅ |
| android-addon | android-arm64 原生扩展 | ✅ **关键突破** |
| npm-updater / inc-update | 增量更新 | ❌ 耗尽上下文，未写码 |
| control-plugin / atomic-shim | 控制面调研 | ✅（按需停止） |
| module-hook | L2 钩子 PoC | ✅ **关键突破** |
| seccomp-shim | seccomp 过滤器 | ✅ |
| data-membrane | 数据膜 | ✅ |
| control-inventory | 860 点盘点 | ✅ |
| warm-start | 秒开 | ✅ |

**总计约 35 个 agent，成功 ~30，失败 ~5。**

---

## 5. 关键约束（每个 agent 都必须知道）

| 约束 | 原因 |
|---|---|
| **不要 kill 正在运行的 DSH** | 那可能是别人的会话（本项目当前会话就在里面） |
| 测试用独立 `DSH_HOME` + 不同端口 | 避免污染运行实例 |
| `curl -o <路径>` 会被容器钩子吞 | 用 `>` 重定向 |
| `&` 起的进程随 bash 调用结束被杀 | 起服务与验证要在同一次调用内 |
| 真 Android root 是 `tsu` | 容器 `su` 只是容器 root |
| Gradle 不可用 | Cortex hook 破坏 `remove()`，只能手工 aapt2+kotlinc+d8 |

---

## 6. 什么时候不该用子智能体

```
✅ 该用：独立的文件、独立的功能、可并行、有明确验收
❌ 不该用：需要跨多文件保持一致的重构、要动正在运行的东西、
          上下文很长的调研（会耗尽）、需要连续调试的真机问题
```

**本项目最成功的三个 agent（android-addon / module-hook / seccomp-shim）都是「单一技术目标 + 明确产物 + 真实验证」。**
