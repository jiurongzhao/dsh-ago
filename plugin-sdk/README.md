# @dshago/plugin-sdk

dsh-ago 插件最小 SDK（平台化 MVP / Wave4）：manifest 校验 + 单测用 mock host。
零运行时依赖，纯 ESM（`"type":"module"`）。

## 目录

- `manifest.schema.json` — 插件 manifest 的 JSON Schema（draft 2020-12）。
- `validate.mjs` — `validateManifest(obj)` / `validateFile(path)`，返回 `{ok, errors[]}`。
- `mock-host.mjs` — `createMockHost({capabilities})`，供插件 `register(host)` 单测。
- `examples/hello-plugin/` — 最小示例插件（`manifest.json` + `index.js`）。
- `test/sdk.test.mjs` — 单测。
- `.../docs/PLATFORM-V1.md` — 平台化 v1 控制面契约。

## 用法

```js
import { validateManifest } from '@dshago/plugin-sdk';
import { createMockHost } from '@dshago/plugin-sdk/mock-host';

validateManifest({ name: '@dshago/x', version: '0.1.0', capabilities: ['mode.read'] });
// => { ok: true, errors: [] }

const { host, calls, emittedEvents } = createMockHost({ capabilities: ['mode.read'] });
host.readMode();          // 已授权，返回 { tier, recommendedEffort }
host.readStats();         // 未声明 stats.read → 抛错
```

## manifest 约定

| 字段 | 必需 | 说明 |
|---|---|---|
| `name` | ✅ | 匹配 `^@dshago/[a-z0-9-]+$` |
| `version` | ✅ | 语义化版本 semver |
| `description` | — | 一句话说明 |
| `dshago.minVersion` | — | 所需最低 dsh-ago 版本 |
| `capabilities` | ✅ | 能力枚举（见下） |
| `contributes` | — | `tools` / `ui` / `routes` 贡献点 |
| `permissions` | — | 可选细粒度授权 |

能力枚举：`mode.read` `mode.write` `tool.register` `ui.settings`
`memory.read` `memory.write` `stats.read` `exec`。

## 测试

```bash
node --test plugin-sdk/test/sdk.test.mjs
```

详见 `.../docs/PLATFORM-V1.md`；与 `docs/PLUGIN-BUNDLES.md` 的分工见该文档末尾。
