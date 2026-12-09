# REMOTE-ACCESS — 官方远程连接与本机 web-access 配置（2026-12-10 实测）

> 结论：**远程连接整套就是官方的**（`dsh-client-remote-connection` + Host 的 connection/auth/credentials/webServer/webApp），
> 我们没有写替代实现；只给启动器加了可选的 `web-access.json` 把官方 `--host/--public-url/--trusted-host` 透传下去（零改后端）。

## 1. 官方远程连接（简述）

- 两种凭据：Token 登录（启动 token → 签名 cookie，链接可重复用到 Host 重启）与 Remote cookie（QR/配对签发，30 天、绑定 host、HttpOnly/SameSite=Strict）；
- QR：一次性 256 位凭据（URL fragment），POST 兑换，Host 只存摘要，120s 过期；
- 配对：匿名页申请 → owner 在设置页核对配对码批准 → 申请方领取 Remote cookie（TTL 300s、有界池、限流）；
- 非 owner Peer 的访问由 `dsh-api-remote-access` 逐方法裁决；
- 官方要求：公布地址必须非 loopback 且对方可达；`--host` 不允许通配；明文 HTTP 会警告凭据明文传输。

## 2. 我们的启动器：`web-access.json`（可选）

放在 `<runtime>/web-access.json`（App 私有 runtime 根目录）或仓库根；`server/start.js` 启动时读取并追加到 dsh 参数：

```json
{
  "host": "192.168.31.134",
  "publicUrl": "http://192.168.31.134:7070/",
  "trustedHosts": ["192.168.31.134", "192.168.31.134:7070"],
  "tlsCert": "/path/fullchain.pem",
  "tlsKey": "/path/privkey.pem"
}
```

- 无此文件 / 坏 JSON → 默认 `127.0.0.1`（安全默认）；
- 8080 反代仍只监听 `127.0.0.1`，但**上游会跟随 host**（否则 dsh 绑非 loopback 后本机 8080 会 502）；
- 远程浏览器请直连 dsh Host（7070 / publicUrl），不要打 8080（8080 是"服务端持有 cookie"的本机便利通道，会绕过官方 QR/配对）；
- 恢复默认：删除 `web-access.json` 并重启 node。

## 3. 真机实测（2026-12-10）

- 绑定 `192.168.31.134:7070` + `publicUrl` + trusted host 后：
  - dsh 启动日志：`dsh web: listening on 192.168.31.134 over plain HTTP; restrict this port...`；
  - 匿名访问 → **401**；本机 8080 → **200**（反代上游已跟随 host）；
  - 官方设置 → 远程连接面板显示：访问地址 `http://192.168.31.134:7070/?token=…`、**二维码登录（可生成）**、配对申请卡片；
- 端到端配对：
  - 另一浏览器（匿名页）点「申请配对」→ Host 面板出现申请：**配对码 `FNE4 92ZM`、来源 IP `192.168.31.134`**；
  - owner 点「批准」→ toast「已批准申请」→ 申请方拿到 Remote cookie 并自动登录；
  - 截图：`docs/images/remote-pair-pending.png`、`docs/images/remote-pair-approved.png`。
- 同机 loopback 形态（官方设计）：访问地址卡显示登录链接、**隐藏二维码**、配对仍可用。

## 4. 安全与边界

- 明文 HTTP 下 token/凭据明文传输；生产建议 **TLS 反代** 或 **Tailscale/WireGuard** 组网（本机仍绑 loopback/内网）；
- QR/登录链接 = owner 权限，别外泄；配对批准的浏览器也是 owner，可继续批准其他设备；
- 绑定 LAN 只是"可达"，**没有**额外鉴权层（官方 token/cookie 之外）；不要在不可信网络裸绑；
- `--host` 通配 `0.0.0.0` 会被官方拒绝（安全设计）。
