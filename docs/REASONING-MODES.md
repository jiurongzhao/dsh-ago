# REASONING-MODES — 「推理模型」四档位（控制细腻度，2026-12-10 实测）

> 用户定案：**推理等级与控制细腻度分开**。官方推理等级保持 `Off / Low / High / Max` 不动（撤销 ultra effort 补丁/插件）；
> 新增独立轴「推理模型」，用插件在官方设置页选择 4 档，只控制**控制细腻度**，不自动改用户 effort，零改官方后端。

## 1. 两个轴

| 轴 | 位置 | 取值 |
|---|---|---|
| **推理等级**（官方） | composer 模型菜单的「推理等级」子菜单 | Off / Low / High / Max（**无 Ultra**） |
| **推理模型**（本插件） | 设置 → 通用设置 → 对话偏好 | 即时 / 思考 / 专业 / 深度研究 |

## 2. 四档（借 ChatGPT 模型命名）

| 档位 | 中文 | 控制细腻度 | 推荐推理等级（仅提示） |
|---|---|---|---|
| **Instant** | 即时 | 仅审计（D0）：记录参数/路径/网络访问，不拦截 | Low/High |
| **Thinking** | 思考（默认） | 参数级 + 路径规则（D0 arg/path）：命中规则时拒绝 | High |
| **Pro** | 专业 | D1/D2：Node Permission Model fs 白名单 + LD_PRELOAD 路径/host | Max |
| **Deep Research** | 深度研究 | D3：cgroup/rlimit 资源限制 + seccomp + ptrace/FUSE | Max |

档位描述里的"推荐推理等级"**只是提示文案**，不会写官方 effort；用户仍可独立选 Low/High/Max。

## 3. 实现（插件，零改官方后端）

- `plugin/dshago-reasoning-modes/`：host 空壳 + client（注册官方 slot `settings.general.group.display.item`，order 5，用官方 `primitives.SegmentedControl` 渲染四档）+ locale zh/en；
- 持久化：`server/start.js` 新增同源 `GET/POST /__dshago/mode`（405/400 校验，原子写 `control/profile.json`；`DSHAGO_PROFILE_FILE` 可覆盖），默认 `thinking`，删文件即回默认档；
  ```json
  {"schema":1,"tier":"deep-research","recommendedEffort":"max","updatedAt":"..."}
  ```
- 打包：`server/start.js` 遍历 `plugin/*/cordis.patch.yml` 追加多个 `--patch`；pack/release 把 `plugin/` 下所有 `@dshago` 插件（目录 + `node_modules/@dshago/<name>`）打进 runtime；
- 撤销 ultra：`scripts/apply-ultra-patch.sh` 删除、pack/release 补丁块回退、`vendor-current/` 零改动（`git diff -- vendor-current` = 0）。

## 4. 验收证据（7085 dsh + 7087 反代，官方设置页）

- 设置 → 通用设置 → 对话偏好出现「推理模型」行；四档可切，默认「思考」，提示"首次使用，默认「思考」档。"；
- 点即时 → "已保存：即时"；点深度研究 → "已保存：深度研究"；整页刷新重进设置仍选中「深度研究」；
- `control/profile.json` = `{"schema":1,"tier":"deep-research","recommendedEffort":"max","updatedAt":"2026-12-09T18:17:57.838Z"}`；
- 官方 Effort 子菜单仅 **Low / High（选中）/ Max**（无 Ultra）；asset 内 adapter 档位 = Off/Low/High/Max，`grep Ultra = 0`；
- boot roster 含 `@dshago/dshago-reasoning-modes` 与 `@dshago/dshago-updates`；`git diff -- vendor-current` = 0；
- 截图：`/tmp/reasoning-modes-shots/{00-settings-general-thinking-default,01-settings-tier-instant,02-settings-tier-deep-research,03-settings-after-reload,05-official-effort-menu}.png`（临时）。

## 5. 边界

- 档位是**控制 profile 选择器**；D1–D3 的实际执行由深绑定刀（Node PM / cgroup / LD_PRELOAD / seccomp / ptrace）提供，见 `control/node-pm-report.md`、`control/cgroup-report.md`；
- `control/` 保持全开放（agent 可读写），档位不是安全边界，是合作式治理 + 审计入口；
- 插件加载失败时行消失（fail-visible），不会静默回退到别的档。
