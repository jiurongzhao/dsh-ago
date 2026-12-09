# Bionic Node 验证与集成方案（Termux 现成包，无构建机）

结论先行：**能。** Termux 的 aarch64 `nodejs` 包是 bionic 构建，可在 Android 上以 App uid 直接执行；通过把硬编码 RUNPATH 重定位为 `$ORIGIN`，无需 root、无需 `LD_LIBRARY_PATH`、无需 Termux 前缀结构即可放到 App 的 `filesDir` 里跑。**但当前 `com.dshago` 的 targetSdk=34（不是 28），要在 SELinux enforcing 的真机上行得通，targetSdk 必须 ≤ 28。**

---

## 1. 来源与版本

- 镜像：`https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main`（实测 200）
- 索引：`dists/stable/main/binary-aarch64/Packages.gz`
- node 包：`nodejs` **26.14.0**（LTS "Lithium"，aarch64），deb sha256 `04d8939b...269618c`
- 依赖 deb（全部来自同一索引，sha256 与索引一致）：

| 包 | 版本 | deb sha256（前 16 位） |
|---|---|---|
| nodejs | 26.14.0 | 04d8939b6fc4ff3d |
| libc++ | 30 | 53d0b84a7ba74590 |
| openssl | 1:3.6.5 | a2fb7856875e63ef |
| c-ares | 1.34.9 | 623d84855e176f3f |
| libicu | 79.1 | 83c980a010e95773 |
| libsqlite | 3.54.1-2 | 3f6368dbaa1faf4d |
| zlib | 1.4 | e3027565ae50bcd8 |
| libffi | 3.8.3 | b02d4d1ce52c70c6 |
| ca-certificates | 1:2026.12.03 | 88f0589eed054306 |
| resolv-conf | 1.3-1 | 0305ab0dfde3fdc5 |

deb 内文件都装在 Termux 前缀 `data/data/com.termux/files/usr/` 下（`bin/node`、`lib/*.so`、`etc/tls/cert.pem`、`etc/resolv.conf`）。

## 2. 二进制性质（实测）

```
$ file bin/node
bin/node: ELF shared object, 64-bit LSB arm64, dynamic (/system/bin/linker64)

$ readelf -l bin/node | grep -i interp
  [Requesting program interpreter: /system/bin/linker64]

$ readelf -d bin/node | grep -E 'NEEDED|RUNPATH'
  (RUNPATH)  Library runpath: [/data/data/com.termux/files/usr/lib]
  (NEEDED)   libz.so.1
  (NEEDED)   libcares.so
  (NEEDED)   libsqlite3.so
  (NEEDED)   libffi.so
  (NEEDED)   libcrypto.so.3
  (NEEDED)   libssl.so.3
  (NEEDED)   libicui18n.so.79
  (NEEDED)   libicuuc.so.79
  (NEEDED)   libc.so        # Android 系统库
  (NEEDED)   libm.so        # Android 系统库
  (NEEDED)   libdl.so       # Android 系统库
  (NEEDED)   libc++_shared.so
```

- 解释器 `/system/bin/linker64` → bionic，非 glibc（对比：`/opt/node26` 是 glibc，不能用于此场景）。
- 体积：`bin/node` 50,403,792 字节；解包后 `usr/lib` ≈ 47MB，完整 `usr/` ≈ 107MB。

## 3. 执行验证（全部真实输出）

App uid/gid = **10101/10101**（`tsu -c "stat -c %u %g /data/data/com.dshago"`）。

### 3.1 root 直接跑

```
$ tsu -c "<dir>/usr/bin/node -v"    # 前缀结构存在，RUNPATH 命中
v26.14.0
```

### 3.2 放到 App dataDir、以 app uid 执行

把运行时复制到 `/data/data/com.dshago/files/node-test/`，用 `setresgid`+`setresuid` 降权到 10101 后 exec：

```
$ tsu -c "python3 drop.py 10101 10101 /data/data/com.dshago/files/node-test/usr/bin/node -v"
v26.14.0

$ tsu -c "python3 drop.py 10101 10101 .../node -e \"console.log(1)\""
1

$ tsu -c "python3 drop.py 10101 10101 .../node t2.js"   # https.get('https://example.com')
T2 resolving+connecting to https://example.com
T2 status 200
T2 OK
```

`process` 信息（app uid 下）：
```
T1 v26.14.0 android arm64
T1 execPath= /data/data/com.dshago/files/node-test/usr/bin/node
```

> 降权说明：本机 `setpriv --reuid --regid --clear-groups` 组合会报 `setresgid failed: Operation not permitted`（此环境的 `no_new_privs`/su 上下文限制，单独 `--reuid` 或 `--regid` 可用）；改用 python `os.setgroups([]) → setresgid → setresuid → execve` 顺序降权，稳定复现 app uid 执行。详见脚本 `drop.py` 思路。

## 4. 前缀问题（核心坑）与解法

Termux 的 node 硬编码前缀 `/data/data/com.termux/files/usr`，具体在：

| 硬编码点 | 影响 | 是否可用环境变量覆盖 | 结论 |
|---|---|---|---|
| `DT_RUNPATH=/data/data/com.termux/files/usr/lib`（node 与**每个 .so** 都有） | 动态库找不到 | `LD_LIBRARY_PATH` **本机实测无效** | 必须重定位 RUNPATH（见下） |
| 默认 SSL_CERT_FILE=…/etc/tls/cert.pem | TLS 证书 | `SSL_CERT_FILE` 有效；且本机还有 Android 系统 CA 回退 | 可覆盖 |
| c-ares 的 resolv.conf=…/etc/resolv.conf | `dns.resolve*()` | 不可覆盖 | 见下 |
| 默认 HOME/TMPDIR/…/home、…/tmp | 临时文件 | `HOME`/`TMPDIR` 有效 | 可覆盖 |
| 默认 shell=…/bin/sh | `child_process` 默认 shell | 传 `shell:'/system/bin/sh'` | 可覆盖 |

### 4.1 `LD_LIBRARY_PATH` 不可用（实测）

去掉前缀结构后仅靠 `LD_LIBRARY_PATH`：

```
$ tsu -c "LD_LIBRARY_PATH=<lib> <dir>/node -v"
CANNOT LINK EXECUTABLE ".../node": library "libz.so.1" not found
```

结论：本机 Android 10（内核 5.10，magisk + cortex 容器）bionic 链接器**不采纳 `LD_LIBRARY_PATH`**（即使 `AT_SECURE=0`），只采纳 ELF 内的 `DT_RUNPATH`。这导致"解包到 filesDir + `LD_LIBRARY_PATH`"这条常规路走不通。

### 4.2 解法：把 RUNPATH 重定位为 `$ORIGIN`（已实测，全绿）

- `bin/node` 的 RUNPATH → `$ORIGIN/../lib`
- `lib/` 下每个 `.so` 的 RUNPATH → `$ORIGIN`（`libc++_shared.so` 本身无 RUNPATH，跳过）

改完后，**不建任何 `/data/data/com.termux/` 前缀、不设 `LD_LIBRARY_PATH`**，直接跑：

```
$ tsu -c "<dir>/usr/bin/node -v"                                  # root
v26.14.0
$ tsu -c "python3 drop.py 10101 10101 <dir>/usr/bin/node -v"     # app uid
v26.14.0
$ ... node -e "console.log(1)"                                    # 1
$ ... node t2.js                                                  # status 200 / T2 OK
```

本机 bionic 链接器支持 `$ORIGIN`（node 自身的 `$ORIGIN/../lib` 已能解析全部直接依赖）。

实现方式：
- **本仓库脚本**：`scripts/fetch-bionic-node.sh` 内置 ELF64 解析 + 字节级 RUNPATH 改写（无需 patchelf）。
- Termux 也提供 `patchelf` 0.19.3（`pool/main/p/patchelf/patchelf_0.19.3_aarch64.deb`），但**本容器里运行报 `libdl.so: cannot open shared object file`**（容器对 bionic 系统库可见性的限制），故脚本用 python 直改字节，规避此问题。

### 4.3 TLS 与 DNS

- **TLS**：`https.get('https://example.com')` 返回 200。即便删掉 `cert.pem` 且 `SSL_CERT_FILE=/nonexistent` 仍 200——Termux 的 OpenSSL 回退到了 Android 系统 CA（`/system/etc/security/cacerts`）。App 若需私有 CA，设 `SSL_CERT_FILE=<自己的 bundle>` 即可。
- **DNS**：`https`/`net` 走 `dns.lookup` → `getaddrinfo`（系统解析器），**不需要** Termux 的 resolv.conf；只有显式 `dns.resolve*()` 走 c-ares，需要硬编码的 `…/etc/resolv.conf`。实测（删掉前缀 resolv.conf 后）：

```
dns.lookup   -> 104.20.23.154     # 正常（getaddrinfo）
dns.resolve4 -> ERR ECONNREFUSED  # 依赖 c-ares 的 resolv.conf
```

App 内多数网络调用只依赖 `dns.lookup`，故 resolv.conf 问题影响面很小；需要 `dns.resolve*` 时，把 `etc/resolv.conf`（内容 `nameserver 8.8.8.8`）也一并内置并在加载前由 App 写回相对位置，或改用 `dns.lookup`。

## 5. 能否用于 targetSdk 28 的 APK

**能（二进制层面已证明），但有两条硬约束：**

1. **targetSdk 必须 ≤ 28。** Android 10+ 禁止从 App 私有目录 `exec`（W^X / exec-from-data 限制），豁免条件是 targetSdk ≤ 28。**实测当前 `com.dshago` 是 `minSdk=29 targetSdk=34`**：

```
$ dumpsys package com.dshago | grep -iE 'targetSdk|minSdk'
    versionCode=1 minSdk=29 targetSdk=34
```

   即：现 APK 的 targetSdk=34，在 SELinux enforcing 的真机上从 filesDir exec node 会被拒。要落地，须把 targetSdk 降到 28（或改用 nativeLibraryDir / 独立进程等其它不触发该限制的方案）。

2. **本机 SELinux 已关闭（`getenforce` → `Disabled`）**，所以本次降权测试能跑通；但这只证明了"uid/gid + 文件权限 + bionic 链接器"这一层，**没有**覆盖 app 的真实 SELinux 域（`untrusted_app`）对 `app_data_file` 的 `execute` 判定。targetSdk 降级后，这一步需在 SELinux enforcing 设备上复测。

## 6. 未验证项

1. **真实 app SELinux 域下的 exec**：`run-as com.dshago` 报 `package not debuggable`，无法以 app 域实测；本次用降权（uid/gid）模拟，且本机 SELinux=Disabled。
2. **targetSdk=28 的真机行为**：当前 APK 是 34，未在 targetSdk=28 的安装包上实测 exec-from-filesDir。
3. **`dns.resolve*()`（c-ares）的 relocatable resolv.conf**：确认依赖硬编码路径，未做"App 写回相对路径"的落地验证。
4. **`npm`/纯 JS 模块加载**：node 内置模块（`require('https')` 等）已随二进制内置，已验证；第三方 `node_modules` 的 `NODE_PATH` 覆盖未逐一验证（应可用，`NODE_PATH` 是标准机制）。
5. **其它架构**：仅 aarch64；x86_64/arm 未验证（索引里同样有对应 deb）。

## 7. 替代方案（若目标不可接受）

- 等构建机，用 NDK/自定义工具链编一个 `--fully-static` 或 `$ORIGIN` RUNPATH 的 node。
- `nodejs-mobile`（预编译 bionic 版，专为 Android 内嵌设计）降级/替换。
- 继续用容器/glibc 方案（`/opt/node26`），不内嵌到 APK。
