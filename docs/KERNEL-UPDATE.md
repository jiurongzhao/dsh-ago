# 内核更新（KERNEL-UPDATE）

> 组件：`kernel/manifest.json` + `scripts/update-kernel.sh`
> 目标：按清单检查并升级内置 Chromium 内核（Cromite），不重装我们的 APK

## 清单驱动

```json
{
  "schema": 1,
  "channel": "stable",
  "version": "153.0.8010.37",
  "package": "org.cromite.cromite",
  "url": "https://gh-proxy.com/https://github.com/.../arm64_ChromePublic.apk",
  "size": 323809949,
  "sha256": "..."
}
```

- 清单放仓库里维护，同时可托管到 Gitee raw 供设备拉取
- `sha256` 若填写则**必须**校验通过，否则中止（防止投毒：本套以 root 运行）
- 上游不可达时**保持现状**，绝不让 App 起不来

## 命令

| 命令 | 行为 |
|---|---|
| `update-kernel.sh --check` | 读已装版本（`tsu -c "dumpsys webviewupdate"`）+ 清单版本，输出「已装 / 清单 / 是否需更新」 |
| `update-kernel.sh --apply` | 下载（支持 `-C -` 断点续传）→ 校验 size/sha256 → `tsu -c "pm install -r --user 0"` → 复查版本 |
| `update-kernel.sh --rollback` | 保留上一版 APK 并重装回去 |

`--check` 实测输出（2026-12-09）：

```text
已装：125.0.6422.165（来源：system-webview:com.android.webview）
清单：153.0.8010.37（channel=stable，包名=org.cromite.cromite）
是否需更新：是（125.0.6422.165 < 153.0.8010.37）
```

## 能力边界

| 设备 | 能更新内核吗 |
|---|---|
| 有 root | ✅ 自动（`pm install` 静默安装） |
| 无 root（容器模式） | ❌ 需要手动安装 |

## 为什么不做「无 root 安装尝试链」（决策记录）

曾计划五级 fallback（tsu → su → cmd → `am start INSTALL_PACKAGE` → 无障碍自动点确认），
实测后放弃，依据：

1. **本机 `android.intent.action.INSTALL_PACKAGE` 没有解析目标**（无系统安装器注册该 action）。
2. 退而用 `VIEW + application/vnd.android.package-archive` 时，该 intent **被第三方应用接走**
   （实测解析到 `com.wuying.devinfo.SplitApkInstallActivity`）——既不可靠，也有被恶意应用劫持的风险。
3. 第④/⑤级在**有 root 的机器上无法端到端验证**，在无 root 机器上也只能「看起来实现了」。

结论：保持单一逻辑——有 root 用 `pm install`，无 root 明确报错提示手动安装。
不做无法验证的 fallback，避免「声称支持但实际不通」。

## 体积与代价

- Cromite arm64 APK 约 **305–324MB**，每次更新要下载 + 安装期双倍磁盘
- 签名一致性：Cromite → Cromite 可覆盖升级；换内核品牌必须先卸载旧包
