# 回归记录（v0.3.34，2026-12-11）

设备：云手机 Android 29，/data 34G 空闲（36G 构建垃圾已清理）。
构建：`apkbuild-v334/com.dshago.apk`，**222,755,867 B**，sha256 `ed3421fb442090359c621a62193861e3305f3d2891dbc79c0e37e6a7e3d15951`。

| # | 项 | 结果 |
|---|---|---|
| 1 | 安装 + 冷启动 | 200，boot 12.9s（安装后 ART/页缓存冷） |
| 2 | `/v1/capabilities` | ✅ control_version=1，features 全 true（engine_upgrade/transactional/rootfast/membrane/apk_update/deep_tier） |
| 3 | `/__dshago/mode` GET/POST | ✅ pro→thinking 热切换，审计 `policy-reload` |
| 4 | `/linux-probe` | ✅ Alpine 3.20.3 + node v20.15.1，`PWD=/`（rootfast 生效） |
| 5 | `/apk-check` | ✅ 正确拒绝 GitHub 残片（5786651B）→ `Release APK 资产疑似残片` |
| 6 | 看门狗 | ✅ kill node 后 8.9s 恢复 200 |
| 7 | 审计轮转 | ✅（前一轮真机验证：3280B→.1，新文件 270B） |
| 8 | 事务升级换入 | ✅ 解压 1.6s → 换入 → 健康检查通过 → boot 4.4s（v0.3.33 轮次） |
| 9 | 磁盘 ENOSPC 场景 | ✅ 解压不完整 → 健康检查失败 → 自动回滚，服务不中断 |

## 发布前待办

1. 修复 GitHub v0.3.22 残片 APK（5.7MB）→ 用 `scripts/publish-github.sh` 发 v0.3.34；
2. 发布后校验 APK size=222,755,867、sha256 一致；
3. 用 `/v1/apk-check` 在设备上验证“可更新”状态。
