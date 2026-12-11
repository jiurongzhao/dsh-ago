# 发布流程（GitHub only）

> Gitee 已弃用；只发 GitHub Release，且**只保留最新一个版本**。

## 前置

- `GH_TOKEN`（Fine-grained PAT，仓库 Releases 读写）；**勿提交/勿打印**；
- 本地构建产物：APK、`runtime.tar.zst`、INSTALL.txt、SHA256SUMS.txt。

## 本地校验

```bash
bash scripts/ci-check.sh          # 语法/单测/payload/版本一致性
sha256sum /path/com.dshago.apk    # 记录
```

## 发布（原子化 + 残片守卫）

```bash
GH_TOKEN=... bash scripts/publish-github.sh v0.3.31 \
  /path/com.dshago.apk runtime.tar.zst INSTALL.txt SHA256SUMS.txt
```

脚本会：
1. 校验 APK ≥ 50MB（拒绝残片）；
2. 创建/复用 Release；
3. 删除其它旧 Release（只留当前）；
4. 删除同名但大小不符的资产（修复历史残片问题）；
5. 分块上传（http.client）并**回读校验 size 与本地一致**。

## 灰度 / Beta 通道（#99）

```bash
# 预演（不上传，只校验大小/参数）
DRY_RUN=1 bash scripts/publish-github.sh v0.3.35 /path/com.dshago.apk
# Beta：Release 标记 prerelease
PRERELEASE=1 GH_TOKEN=... bash scripts/publish-github.sh v0.3.35 /path/com.dshago.apk
# 转正：用同版本号再跑一次（不带 PRERELEASE）即可覆盖为正式
```

## 发布后验证

```bash
curl -s https://api.github.com/repos/jiurongzhao/dsh-ago/releases/latest | \
  python3 -c "import json,sys;d=json.load(sys.stdin);print(d['tag_name']);[print(a['name'],a['size']) for a in d['assets']]"
```

APK 大小应与本地一致（约 225MB）；`runtime.tar.zst` 同理。

## 注意

- 每次发布前先修 GitHub 上历史残片资产（v0.3.22 的 5.7MB APK），再发新版；
- 若 GitHub TLS 偶发失败（本环境见到过 -110），重试即可；脚本幂等。
