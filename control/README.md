# control/ — L2 控制层（实验性 PoC）

用 Node ESM 模块加载钩子（`module.registerHooks`）在**不改 vendor 一个字节**的前提下，
观测并（可选）包装 DSH 内部模块的导出函数。

## 文件

- `hook.mjs` — 唯一的实现。通过 `NODE_OPTIONS=--import` 在进程最早阶段加载。

## 用法

```bash
cd /home/sfghhb/work/dsh-ago

# 1) 只记录 @deepseek-ai/* 模块加载（JSONL）
CONTROL_LOG=/tmp/load.log \
NODE_OPTIONS="--import /home/sfghhb/work/dsh-ago/control/hook.mjs" \
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js --version

wc -l /tmp/load.log        # 加载记录数

# 2) 记录 + 包装 executeToolBatch（before/after 拦截日志打到 stderr）
CONTROL_WRAP=1 \
NODE_OPTIONS="--import /home/sfghhb/work/dsh-ago/control/hook.mjs" \
/opt/node26/bin/node /tmp/wrap-demo.mjs
```

## 环境开关

| 变量 | 作用 |
| --- | --- |
| `CONTROL_LOG` | JSONL 加载日志路径；缺省写 stderr |
| `CONTROL_WRAP=1` | 启用对 `@deepseek-ai/dsh-tools` 的 `executeToolBatch` 包装 |

## 实现要点（详见 `../docs/MODULE-HOOK.md`）

- `resolve` hook 只透传，绝不短路/改写，否则进程找不到模块。
- `load` hook 必须是**同步**的：ESM loader 存在同步加载路径（`loader.loadSync`），
  异步 load hook 会在该路径被 `ERR_INVALID_RETURN_PROPERTY_VALUE` 拒绝（实测见文档）。
- 默认 loader 把 `source` 作为 `Buffer` 返回，包装时需 `toString('utf8')` 后拼接、再以字符串返回。
- 包装利用 ESM 的**活绑定**：函数声明是可变的模块绑定，在定义模块末尾追加一次赋值，
  即可让所有导入方（含 `ToolsService.execute()`）看到被包装后的版本。

## 演示脚本（临时文件，不入库）

```js
// /tmp/wrap-demo.mjs
import { executeToolBatch } from 'file:///home/sfghhb/work/dsh-ago/vendor-current/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js'
const out = await executeToolBatch({ calls: [] }, {})
console.log('[demo] executeToolBatch returned:', JSON.stringify(out))
```
