# prebuilt/bionic-node

从 Termux 官方源拉取、经 RUNPATH 重定位（`$ORIGIN`）的 **bionic node 运行时**，供 App 在 `filesDir` 内以 app uid 执行。

> 大体积二进制（node ≈ 50MB，lib ≈ 47MB）**不入库**。用 `scripts/fetch-bionic-node.sh` 一键重建，本目录只保留本说明；重建后生成 `SHA256SUMS` 供校验。

## 一键重建

```bash
scripts/fetch-bionic-node.sh
# 可选：换镜像
MIRROR=https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main scripts/fetch-bionic-node.sh
```

产物目录结构：

```
server/prebuilt/bionic-node/
├── bin/node          # v26.14.0，RUNPATH=$ORIGIN/../lib，chmod +x
├── lib/              # 全部 .so + 符号链接，RUNPATH=$ORIGIN；含 engines-3/、ossl-modules/
├── etc/
│   ├── tls/cert.pem      # CA 证书（私有 CA 时经 SSL_CERT_FILE 指向；日常可走 Android 系统 CA）
│   ├── resolv.conf       # 供 c-ares 的 dns.resolve*()（内容 nameserver 8.8.8.8）
│   └── hosts
├── SHA256SUMS        # 生成后所有文件的 sha256
└── README.md
```

## 来源与 sha256

- 镜像：`https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main`，索引 `dists/stable/main/binary-aarch64/Packages.gz`。
- 架构：aarch64；解释器 `/system/bin/linker64`（bionic）。

| 包 | 版本 | deb sha256 |
|---|---|---|
| nodejs | 26.14.0 | `04d8939b6fc4ff3d7c42d46c9700a214813e51e1385451eb2d52725bf269618c` |
| libc++ | 30 | `53d0b84a7ba7459024257cb94d5b136fe13ef858567f65a8064b35950799f2ca` |
| openssl | 1:3.6.5 | `a2fb7856875e63ef6b90442752e05974813372c3ca86d2513a78ea43c67a0f8b` |
| c-ares | 1.34.9 | `623d84855e176f3f2a415d24c0e1d2f529356f4b5439bb3313e6d7ff0da4585c` |
| libicu | 79.1 | `83c980a010e957738e3567127801d66a1b9bd7e404a4fda98788048ee57d606c` |
| libsqlite | 3.54.1-2 | `3f6368dbaa1faf4d6edf2844f6312d5eea25ebf1aea5912bd5cf622f7cb0083c` |
| zlib | 1.4 | `e3027565ae50bcd8ba5113c988b589754ae192c9cc3e6afbe3e4ed7c06b2598e` |
| libffi | 3.8.3 | `b02d4d1ce52c70c621f2c550d4b79b465b5ab4b89a0f29719657ccef946de73b` |
| ca-certificates | 1:2026.12.03 | `88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540` |
| resolv-conf | 1.3-1 | `0305ab0dfde3fdc5adafb673f4b920d20f4532a19cbfa9981429e2428601e974` |

**重定位后的 `bin/node` sha256**（RUNPATH=`$ORIGIN/../lib`）：

```
b244640773a8100419c9e77cb79a9322e32477ff664fe014fcb6f8a9916ec677  bin/node
```

`etc/tls/cert.pem` sha256：

```
e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12  etc/tls/cert.pem
```

其余库文件见生成后的 `SHA256SUMS`。

## 部署到 App filesDir

1. 解包/下载本目录产物到 `filesDir/bionic-node/`。
2. App 内 `Runtime.getRuntime().exec(filesDir + "/bionic-node/bin/node", ...)` 或 JNI `execve`。
3. 环境变量（可选）：
   - `SSL_CERT_FILE=<filesDir>/bionic-node/etc/tls/cert.pem`（私有 CA 时；不设则走 Android 系统 CA）
   - `HOME`/`TMPDIR` 指向可写目录
   - 需要 `child_process` 时 `shell: '/system/bin/sh'`

## 已知限制（详见 `docs/BIONIC-NODE.md`）

- **targetSdk 必须 ≤ 28**：Android 10+ 禁止从 App 私有目录 `exec`，targetSdk ≤ 28 才豁免。当前 `com.dshago` 实测 targetSdk=34，需降级后再真机验证。
- **`LD_LIBRARY_PATH` 无效**：本机 bionic 链接器不采纳它；依赖已通过 `$ORIGIN` RUNPATH 解决，勿再依赖该变量。
- **`dns.resolve*()` 走 c-ares**，需 `etc/resolv.conf`；`dns.lookup`/`https`/`net` 走系统 `getaddrinfo`，无需 resolv.conf。
- **SELinux**：本机已关闭（`getenforce=Disabled`），app 真实 SELinux 域下的 exec 未覆盖。
