# REASONING-ULTRA — 官方推理档位新增 `ultra`（2026-12-10 实测）

> 用户定案：走「官方 vendor 补丁」路径（方案 A）；**不做控制面板、不做 locked 策略**，
> `control/` 保持全开放（agent 可读写）。`ultra` 是官方推理档位里的新档，用来标记
> “细粒度/深控模式”；本轮只落地档位本身（UI + 事件 + wire），控制面按 ultra 切换 profile 是下一步。

## 1. 实现（只打 staged runtime，仓库 `vendor-current/` 保持 pristine）

补丁落在 `@deepseek-ai/dsh-llm-deepseek/lib/index.js` 六处：

1. 常量 `const ULTRA_REASONING_EFFORT = brandString("ultra");`
2. `REASONING_EFFORTS` 末尾加
   `{ id: ULTRA_REASONING_EFFORT, name: "Ultra", description: "Fine-grained control mode for high-stakes tasks." }`
   —— 官方 UI 的 Effort 菜单直接读这个数组，所以 **UI 自动出现 “Ultra”**，不需要改前端。
3. 配置 union `reasoningEffort: z.union(["off","low","high","max"])` 加 `"ultra"`。
4. `defaultEffort` 三目链补 `ultra → ULTRA_REASONING_EFFORT`。
5. 请求校验数组 `["off","low","high","max"]` 加 `"ultra"`。
6. 请求构造 `output_config: { effort }` → `{ effort: effort === "ultra" ? "max" : effort }`：
   **provider 只认 low/high/max，ultra 在线上就是 max**（无法再高）。

打包集成（runtime 更新后 ultra 不能丢）：

- 新增幂等脚本 `scripts/apply-ultra-patch.sh <runtime-dir>`（python 精确替换 + 4 项断言 + `node --check`；二次执行全部“幂等跳过”）；
- `scripts/pack-runtime.sh` 与 `scripts/release-runtime.sh` 在 staging 应用它并 grep 断言
  （Ultra 条目 / `"ultra"` 校验 / `ultra→max`），**缺一处直接 fail**。

## 2. 验收证据（官方 UI 实例 7085 + 假 provider）

| 项 | 结果 |
|---|---|
| 官方 Effort 菜单 | Low / High / **Max** / **Ultra**（Ultra 打勾），截图 `docs/images/official-ultra-effort-menu.png` |
| 选择持久化 | 整页刷新后模型按钮仍显示 `DeepSeek-V4.1-Flash Ultra` |
| 会话事件 | `{"type":"model/selection","data":{"provider":"deepseek-official","model":"deepseek-flash","reasoningEffort":"ultra"}}` |
| wire 映射 | 假 Messages SSE server 捕获 `POST /v1/messages`：`model=deepseek-flash`、`thinking={"type":"enabled"}`、**`output_config={"effort":"max"}`**、`x-api-key` 存在 |
| 资产 | `app/src/main/assets/runtime.tar.zst` = 260,888,751 B，sha256 `f06f7a78…68e517`；解包后 adapter 含 `name:"Ultra"`、`"ultra"` 校验、`ultra→max` |
| APK | 261,710,741 B，sha256 `b194574f…bcbf85`；包内 `assets/runtime.tar.zst` 逐字节 sha 同资产 |
| 设备 | 新 APK 已安装并 fresh run；runtime 内 adapter 含 `effort === "ultra" ? "max"`（grep 通过）。注意：fresh install 清空了 profile，模型选择器要先配置/登录模型才出现（不是补丁问题） |

## 3. 边界

- provider 侧无法超过 `max`：ultra = “max 推理 + 深控模式标记”，不是更多 token。
- 目前 ultra **还没有**联动控制面（L2 膜 / 深原子 D1–D3）；下一步：选中 ultra → 严格 profile（参数级/路径级/资源级），普通档位保持默认。
- runtime 更新必须带补丁：`pack-runtime` / `release-runtime` 已 fail-closed；漏打会直接打包失败。
- 全开放策略下，agent 仍可读写 `control/`；ultra 不是安全边界，只是用户意图 + 合作式模式的入口。

## 4. 复现

```bash
# 打补丁（幂等）
bash scripts/apply-ultra-patch.sh /path/to/runtime

# 打包（自动应用 + 断言）
bash scripts/pack-runtime.sh --zstd --zstd-level 9
BUILD_DIR=/home/sfghhb/apkbuild-final OUT_APK=/home/sfghhb/apkbuild-final/com.dshago.apk \
  bash scripts/manual-build.sh
```
