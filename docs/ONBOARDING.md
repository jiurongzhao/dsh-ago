# 原生登录页（OnboardingActivity）

## 定位

把首启 launcher 从 WebView 版 `LoginActivity` 换成**原生 Android 登录/欢迎页** `OnboardingActivity`：
卡片式布局 + 主色按钮 + API Key 输入/校验/掩码 + 「账号登录」置灰 + 「稍后配置」跳过，
保存后进入**现有**的「`FirstRunInitializer` → `MainActivity`」流程。

> 范围收窄（用户拍板）：只借鉴 dsh-Go 的**登录界面**视觉与结构；**不**做多步骤 onboarding、
> **不**做底部进度胶囊、**不**做步骤持久化、**不**做解压与设置的流程重构、**不**引入其 rootfs/运行时方案。
> `MainActivity` / `InitActivity` / `FirstRunInitializer` 既有逻辑一律不动。

## 流程

```
点开 App（launcher = OnboardingActivity）
  ├─ 已初始化过（.initialized 标记存在）→ 视为已完成登录，初始化就绪后自动放行
  └─ 首次启动：
        后台线程跑 FirstRunInitializer.run（沿用现有流程，不动它）
        UI：欢迎/登录卡片
           ├─ 输入 API Key（sk- 前缀 + 长度≥20 + 掩码 sk-…a3f9 + 去空白）→ 保存 → 写凭据
           ├─ 「使用账号登录」置灰（需运行环境就绪后可用）
           └─ 「稍后配置」跳过
        运行环境就绪 && 用户已处理 → startActivity(MainActivity) + finish()
        运行环境未就绪 → 兜底：重试 / 复制启动命令 / 打开容器终端
```

- 初始化进度走现有 `FirstRunInitializer.run(step, percent)` 回调，显示在底部状态行（非 dsh-Go 的玻璃胶囊）。
- 无步骤持久化：用已有的 `.initialized` 标记判断「是否走过首启」，不新增 `onboarding_step`。

## 凭据保存

与 WebView 版 `LoginActivity` 口径一致（同一项目约定，非外部代码）：

1. `filesDir/credentials.json`（`MODE_PRIVATE`，收紧 0600）——`{ "apiKey": …, "remember": true }`，用于下次回填。
2. 尽力写入 DSH 凭据文件 `$ROOT_DIR/.dsh/.credentials.yaml`（version 1）+ `.env`（经 `su`，base64 落盘避免特殊字符），
   由 `FirstRunInitializer.startService` 设置的 `DSH_HOME` 下的 node/dsh 进程读取。

## 与 dsh-Go 的对照

| 项 | dsh-Go（参考） | 本实现 |
|---|---|---|
| API Key 输入 + 掩码 `sk-…a3f9` | 借设计（掩码/校验思路） | 独立实现 `maskKey` / `validateKey` |
| `sk-` 前缀 + 长度校验 | 借设计（字段规则） | 独立实现，`sk-` + 长度 ≥ 20 |
| 去空白 | 借设计 | 独立实现 `stripWhitespace` |
| 「账号登录」置灰 + 需就绪说明 | 借设计 | 独立实现，恒置灰（本版先支持 API Key） |
| 「稍后配置」跳过 | 借设计 | 独立实现，单跳过入口 |
| 卡片式 / 主色按钮 / 深色（#101010 + #4F8CFF） | 借配色与结构 | 独立 XML + GradientDrawable |
| 多步骤 onboarding（外观/权限/连接/完成） | **不借** | 单页 |
| 底部玻璃进度胶囊 `◔ 运行环境 42%` | **不借** | 简单状态行 |
| 步骤持久化 `onboarding_setup_step` | **不借** | 复用 `.initialized` 标记 |
| 解压与设置并行流程重构 | **不借** | 沿用现有 `FirstRunInitializer` |

## 许可声明

参考项目 `ccch1mneyyy/dsh-Go` 为 **AGPL-3.0**。本实现**只借鉴不可版权化的设计思想**
（布局结构、字段设计、交互方式、配色风格），**未复制其源码**；Kotlin/XML 均为独立编写，
变量命名、注释、函数划分均未沿用其源码。文档中不贴其源码，仅作设计对照。

## 未验证项

- 真机端到端（安装 → 首启 → 输入 key → 进入 MainActivity）以实跑为准，见构建结果。
- API Key 实际被 DSH 进程读取（`.credentials.yaml`）未在设备上做端到端断言。
- 账号登录路径本版未接入（置灰），后续如需 OAuth 需另行实现。
- 无障碍/悬浮窗等服务的中英双语为顺手补齐，未回归验证相关功能。
