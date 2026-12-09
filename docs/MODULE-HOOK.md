# MODULE-HOOK — L2 控制层（实验性 PoC）

> 状态：实验性。只新增 `control/hook.mjs` 两个配置文件，**未改 vendor/app 一个字节**。
> 环境：Node `/opt/node26/bin/node` v26.14.0；vendor `vendor-current/node_modules/@deepseek-ai/`（381 包）；
> 入口 `@deepseek-ai/dsh/lib/bin.js`（动态 `import("./bin-W6I3O0EG.js")`）。

---

## 1. 目标

在不修改、不打补丁 vendor 的前提下，用 Node 自身的 ESM 模块加载钩子：

1. **观测**：记录进程内每一个 `@deepseek-ai/*` 模块的加载（名字 + 耗时，JSONL）。
2. **包装**：对某个导出函数做 before/after 拦截（演示对象：`@deepseek-ai/dsh-tools` 的 `executeToolBatch`）。

一句话：把「行为改变」从磁盘文件搬进进程内存的加载器里。

---

## 2. 机制

### 2.1 入口注入时机

`NODE_OPTIONS=--import ./control/hook.mjs` 让 Node 在加载**入口模块之前**先执行 `hook.mjs`。
因此 `registerHooks` 一定先于 DSH 任何业务模块完成注册：

```
node 启动
  └─ 执行 --import 的文件：control/hook.mjs
       └─ module.registerHooks({ resolve, load })   ← 此刻 DSH 还一个模块都没加载
  └─ 加载入口 bin.js → 动态 import bin-W6I3O0EG.js → ...（全部经过上面的 hook）
```

### 2.2 两个钩子

`module.registerHooks` 是 Node 22.10+ 引入、26 中可用的**同步** hooks API（区别于旧的
`--experimental-loader`/`module.register` 的 async loader）。我们注册两个钩子：

```js
import { registerHooks } from 'node:module'

function resolve(specifier, context, nextResolve) {
  return nextResolve(specifier, context)   // 只透传，绝不改写/短路
}

function load(url, context, nextLoad) {
  if (!url.includes('@deepseek-ai/')) return nextLoad(url, context)  // 无关模块直接放行
  const t0 = performance.now()
  const result = nextLoad(url, context)     // 默认 loader 真正读盘
  const ms = performance.now() - t0
  // ... 写 JSONL 记录 { name, url, format, sourceBytes, durationMs }
  // ... 可选：对目标模块返回 source + 包装片段
  return result
}

registerHooks({ resolve, load })
```

- **`resolve`**：只调用 `nextResolve` 并原样返回。改这里会改变模块解析，等于把进程搞坏，所以绝不动。
- **`load`**：在默认 loader 读盘后、模块求值前拿到**最终 file URL 与源码**。这是唯一需要观测/改写的点。

### 2.3 为什么 `load` 必须是同步的（一次真实踩坑）

最初把 `load` 写成 `async function load(...)`，`--version` 直接崩：

```
TypeError [ERR_INVALID_RETURN_PROPERTY_VALUE]:
  Expected a string, an ArrayBuffer, or a TypedArray to be returned for the
  "source" from the "load" hook but got undefined.
    at validateSourceStrict (node:internal/modules/customization_hooks:293:11)
    at #loadSync (node:internal/modules/esm/loader:880:16)
```

原因：ESM loader 有**同步加载路径**（`loader.loadSync`），异步 `load` 钩子在该路径拿不到
合法 `source`，被 `validateSourceStrict` 拒绝。改成同步 `function load(...)` 后 `--version` 正常输出。
结论：**`registerHooks` 的 `load` 钩子要同步**；默认 loader 返回的 `source` 是 `Buffer`（TypedArray），
改写前先 `toString('utf8')`。

### 2.4 包装原理：ESM 活绑定（live binding）

目标 `executeToolBatch` 在压缩产物 `dsh-tools/lib/shared-*.js` 里的形态是：

```js
async function executeToolBatch(input, pipeline) { /* ... */ }
// ...
export { /* ... */ executeToolBatch as o /* ... */ }   // 导出为压缩名 o
```

- 函数声明创建的是**可变的模块绑定**（类似 `let`）。
- `export { executeToolBatch as o }` 建立的是**活绑定**：任何对该本地变量的重赋值都会同步反映到
  所有导入方（`pipeline.js` 再导出、`index.js` 里 `ToolsService.execute()` 内部调用它）。

于是 hook 只需在该模块源码末尾**追加**一段自包含代码，在模块求值时把绑定替换成包装函数：

```js
;{ // [control] injected by control/hook.mjs (L2)
  const __ctlOrig = executeToolBatch
  let __ctlCalls = 0
  executeToolBatch = async function (input, pipeline) {
    __ctlCalls += 1
    process.stderr.write('[control] before executeToolBatch #' + __ctlCalls + '\n')
    try {
      const r = await __ctlOrig(input, pipeline)
      process.stderr.write('[control] after  executeToolBatch #' + __ctlCalls + ' ok\n')
      return r
    } catch (e) { /* ...log... */ throw e }
  }
}
```

选 `executeToolBatch` 的原因：它是**所有工具批量执行的唯一咽喉**（`ctx.tools.execute()` →
`ToolsService.execute()` → `executeToolBatch`），拦截它等价于拦截整个工具执行管道。
识别目标模块用「包名 + `async function executeToolBatch\s*\(`」双条件，避免误伤 `index.js`/`pipeline.js`
这些只 `export`/`import` 该名字、但并不声明该函数的转发文件。

---

## 3. 为什么这比官方 Cordis API 更细

| 维度 | Cordis 官方 API | module hook（本 PoC） |
| --- | --- | --- |
| 可观测面 | 只看到 DSH 显式暴露的服务/事件/waterfall 扩展点 | 看到**每个模块的源码与加载**，包括未导出的内部函数 |
| 能拦到什么 | `ctx.tools` 上注册的工具、事件监听 | 任意函数体，含 minified 内部实现 |
| 是否动 vendor | 不用改，但扩展点之外无能为力 | 不用改，且能触及扩展点之外 |
| 生命周期 | 随插件装卸 | 随进程启动，先于一切业务代码 |
| 代价 | 无 | 进程内注入源码；依赖活绑定/名字，对压缩名与哈希文件名脆弱 |

Cordis 的 `tools/execute`、`tools/pre-execute` 等 waterfall 是 DSH **主动留出的**接口；而本 PoC 演示的是
「没有留接口也能拦」——例如把 `executeToolBatch` 这个未暴露为 Cordis 服务的内部函数包起来。

---

## 4. 「零文件修改但改变行为」的边界

- **磁盘零改动**：`git diff` 下 vendor/app 不变；包装源码在内存中拼接，进程退出即消失。
- **进程内行为已改变**：被包装进程里的 `executeToolBatch` 确实被替换了。所以它是「文件上透明、
  运行时可见」——适合观测、审计、灰度、故障注入；**不适合**当作「什么都没变」的安全论证。
- **只影响带着 hook 启动的进程**：不带 `NODE_OPTIONS` 的普通启动完全不受影响。
- **仅覆盖 ESM**：`load` 钩子覆盖 ESM 模块；CJS `require` 需要 Node 的 `require` 钩子变体或
  `require-in-the-middle` 一类工具（本 PoC 未做）。
- **单钩子限制**：一个线程只能有一组同步 hooks；若目标进程已自带 loader（DSH 某些加载路径可能
  注册），`registerHooks` 会抛错（见 §8 兜底）。
- **对压缩名脆弱**：依赖 `executeToolBatch` 字面名与 `async function ...(` 形态，minifier 换名或
  改写成 `const executeToolBatch = async (...) =>` 时匹配失效。`shared-DzeEFgIh.js` 这种哈希文件名
  每版本都会变（本实现按「包名 + 源码内容」识别，不按文件名，所以对文件名哈希鲁棒）。

---

## 5. 与 LD_PRELOAD（L3）/ seccomp（L4）对比

| 层 | 技术 | 作用点 | 能看到什么 | 典型用途 | 代价/限制 |
| --- | --- | --- | --- | --- | --- |
| **L2** | `module.registerHooks` / `--experimental-loader` | 进程内 JS 模块加载器 | 模块源码、导出函数、加载耗时 | 观测、函数级包装、mock、埋点 | 仅 ESM、仅本进程、依赖 JS 名字 |
| **L3** | `LD_PRELOAD` 共享库 interpose | 动态链接器/glibc ABI | 系统调用级：`read/write/socket/fork/exec` | 拦截文件/网络/进程系统调用 | 需编译 `.so`、ABI 匹配、影响所有进程、无法理解 JS 语义 |
| **L4** | `seccomp`/`seccomp-bpf` | 内核 syscall 入口 | 只能 allow/deny syscall，无参数级 JS 语义 | 硬性沙箱、禁止危险 syscall | 最硬但最钝，管不到「进程内合法调用做了什么」 |

递进关系：**L2 最细（JS 语义）但最脆弱；L4 最硬（内核）但最钝；L3 居中（ABI）。**
本 PoC 只做了 L2。

---

## 6. 实测输出

### 6.1 `dsh --version`（记录模块加载）

```bash
cd /home/sfghhb/work/dsh-ago
CONTROL_LOG=/tmp/dsh-control-load.log \
NODE_OPTIONS="--import /home/sfghhb/work/dsh-ago/control/hook.mjs" \
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version
```

stdout：

```
0.2.3-alpha.4
```

stderr（banner）：

```
[control] registerHooks installed ; wrap=OFF ; log=/tmp/dsh-control-load.log
```

日志 `wc -l`：

```
13 /tmp/dsh-control-load.log      # 13 条加载记录，覆盖 12 个不同包
```

样例 JSONL：

```json
{"ts":1796823037956,"event":"load","name":"@deepseek-ai/dsh","url":"file:///home/sfghhb/work/dsh-ago/vendor-0.2.3-alpha.4/node_modules/@deepseek-ai/dsh/lib/bin.js","format":"module","sourceBytes":1182,"durationMs":0.16}
{"ts":1796823037961,"event":"load","name":"@deepseek-ai/dsh-app-boot","url":"file:///home/sfghhb/work/dsh-ago/vendor-0.2.3-alpha.4/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js","format":"module","sourceBytes":483696,"durationMs":0.318}
{"ts":1796823037973,"event":"load","name":"@deepseek-ai/cordis","url":"file:///home/sfghhb/work/dsh-ago/vendor-0.2.3-alpha.4/node_modules/@deepseek-ai/cordis/lib/index.js","format":"module","sourceBytes":67909,"durationMs":0.143}
```

命中的 12 个包：`cordis`、`cordis-plugin-group`、`cordis-plugin-loader`、`cosmokit`、`dsh`、
`dsh-app-boot`、`dsh-atomic-write`、`dsh-error`、`dsh-home-paths`、`dsh-launch-environment`、
`dsh-native-command`、`dsh-official-bundles`。

> 注意：`--version` 走的是轻量路径（打印版本即退），只加载 13 个模块；完整启动一个 DSH 实例
> 会加载远多于这个数。这不是 bug，是 `--version` 本身就很短。

### 6.2 包装拦截（`CONTROL_WRAP=1`）

演示脚本（临时文件，不入库）用一个空批次调用被包装的函数：

```bash
CONTROL_WRAP=1 \
NODE_OPTIONS="--import /home/sfghhb/work/dsh-ago/control/hook.mjs" \
/opt/node26/bin/node /tmp/wrap-demo.mjs
```

真实输出（截取关键行）：

```
[control] registerHooks installed ; wrap=ON ; log=stderr
{"ts":...,"event":"load","name":"@deepseek-ai/dsh-tools","url":".../dsh-tools/lib/shared-DzeEFgIh.js","format":"module","sourceBytes":80870,"durationMs":0.212}
[control] wrapping executeToolBatch in file:///.../dsh-tools/lib/shared-DzeEFgIh.js (source appended, 0 vendor bytes changed)
[control] before executeToolBatch #1 calls=0
[control] after  executeToolBatch #1 ok 0ms
[demo] executeToolBatch returned: {"results":[],"additionalContexts":[],"concluded":false}
```

`before/after` 两条日志即为「某函数调用被拦截」的直接证据；返回值与原函数一致。

---

## 7. 出处

- Node 官方 ESM hooks：<https://nodejs.org/api/module.html#moduleregisterhooks>（`registerHooks`、
  `resolve`/`load`、`shortCircuit` 语义）
- Node 官方 loader 历史：`--experimental-loader` / `module.register`（async loader，本 PoC 的兜底）
- OpenTelemetry 的 CJS 插桩：`require-in-the-middle`（Elastic 维护），
  <https://github.com/elastic/require-in-the-middle>
- DataDog 的 ESM 插桩：`import-in-the-middle`，
  <https://github.com/DataDog/import-in-the-middle>（与本 PoC 同思路：改写 ESM 源码以包装导出）
- V8 inspector（Debugger API）：走 `Inspector`/`Runtime.evaluate` 的另一种进程外插桩路线，
  与 loader hook 正交。

---

## 8. 兜底与未验证项

**兜底（若 `registerHooks` 不可用）**——本环境 `registerHooks` 可用，故未实际触发，仅记录方案：

- 旧 async loader：`NODE_OPTIONS="--experimental-loader ./control/loader.mjs"`，实现
  `export async function resolve(...)` / `export async function load(...)`。
- 或 `--import` 一个调用 `module.register('./control/loader.mjs', import.meta.url)` 的引导文件。
- 若进程已注册 loader，`registerHooks` 会抛「only one hooks set」类错误，需先了解目标进程是否
  自带 loader（DSH 的 `cordis-plugin-loader` 主要是插件层加载，未必占用 Node loader 钩子；未逐一验证）。

**未验证项（诚实列出）：**

1. 包装只在**独立进程 + 空批次合成调用**上证明 before/after 生效；尚未在**真实 DSH 第二实例上
   由 agent 真正触发一次工具调用**端到端验证（刻意未起第二实例，避免任何触碰当前运行会话的风险）。
2. CJS `require` 路径的包装未做（本 vendor 基本是 ESM，但未穷举 `.cjs`/native addon）。
3. 与 DSH 自有 loader 的共存未测（`registerHooks` 单钩子限制）。
4. 对 `const executeToolBatch = async () => ...` 这类「不可重赋值」导出的改写方案未测（需改为
   在定义点做源码替换，而非尾部追加赋值）。
5. 压缩产物换名/重构后，`async function executeToolBatch\s*\(` 匹配可能失效；已按内容识别、
   不按哈希文件名，但未做正/负样例回归。

---

## 9. 复现命令汇总

```bash
cd /home/sfghhb/work/dsh-ago

# 观测：--version + 加载记录
CONTROL_LOG=/tmp/load.log \
NODE_OPTIONS="--import $PWD/control/hook.mjs" \
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version
wc -l /tmp/load.log

# 包装：独立进程合成调用
cat > /tmp/wrap-demo.mjs <<'EOF'
import { executeToolBatch } from 'file:///home/sfghhb/work/dsh-ago/vendor-current/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js'
console.log(JSON.stringify(await executeToolBatch({ calls: [] }, {})))
EOF
CONTROL_WRAP=1 NODE_OPTIONS="--import $PWD/control/hook.mjs" \
/opt/node26/bin/node /tmp/wrap-demo.mjs
```
