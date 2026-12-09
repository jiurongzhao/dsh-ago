# 构建与部署指南（从零到可安装 APK）

本文描述如何从本仓库产出并安装 dsh-ago：一个把 DeepSeek Harness（DSH）的 Web 界面
跑在 Android 上、并附带一个 root 终端的 App。

**先读这一段**：本工程有 **两个外部二进制产物** 必须由你自己准备，仓库里没有、也无法
自动下载：

| 外部产物 | 放到哪里 | 谁提供 |
| --- | --- | --- |
| Chromium APK | `app/src/main/assets/chromium/browser.apk` | 步骤①，三种来源任选 |
| aarch64 Linux glibc 的 node | `app/src/main/assets/runtime/node` | 步骤②，Node.js 官方发行版 |

另外依赖准备（步骤④）是本工程最容易失败的一步：`vendor/` 里的 370 个包不是普通
`node_modules` 布局，需要一层软链接才能在设备上被 Node 解析；它们还依赖 **58 个未随仓库
附带的外部包**（`zod`、`yaml`、`koffi` 等）。缺任何一个都会让服务端起不来。

已经验证过的部分只有 `server/` 的离线冒烟（反代注入 + token 校验 + root PTY，
8/8 通过，用假上游模拟 dsh），见 [VERIFY](VERIFY.md)；**本文档描述的其余环节都还没有被
端到端验证过**，第一次做请按第 9 节的验证清单逐项确认。

---

## 0. 产物与运行时拓扑

构建产物：`app/build/outputs/apk/release/` 下的 APK，**体积约 300-400 MB**
（内嵌 Chromium + 370 个包 + node 二进制，压缩后仍然很大）。代价见
[KNOWN-LIMITS](KNOWN-LIMITS.md)。

设备上跑起来后有三个本机端口：

```text
App 内置 Chromium/WebView ──加载──> http://127.0.0.1:8080   （server/start.js 反向代理）
                                          │
                                          └──转发──> http://127.0.0.1:7070
                                                        （dsh --profile web，DSH 自带 Web 服务）
终端面板 ──连接──> ws://127.0.0.1:8081/term?token=...        （root PTY，token 校验）
```

入口与进程关系：

- Android 壳：`app/`（Kotlin，包名 `com.dshago`，minSdk 29），负责授权 su、
  静默安装内嵌 Chromium、把 assets 释放到 `/data/local/tmp/dsh-ago/`、拉起 node。
- Node 服务端入口：`server/start.js`（CommonJS，依赖 `ws`、`node-pty`、`http-proxy`）。
- DSH 本体入口：`vendor/deepseek-ai/dsh/lib/bin.js`，以 `web --port 7070 --host 127.0.0.1`
  启动（等价于 `--profile web`，会使用内置模板 `web` = `dsh-base` + `dsh-web-app`）。
- 工作目录固定为 `/data/local/tmp/dsh-ago`。

---

## 1. 构建机要求

- **x86_64 Linux**（ARM 主机不行：Android SDK 的 `aapt2`/`d8` 与 Chromium 预编译产物按
  x86_64 提供，交叉构建会失败）。`scripts/build-apk.sh` 会先检查这一条。
  注意本仓库的编写环境是 **Android aarch64 + root**（不是构建机）：
  在那台机器上跑 `scripts/build-apk.sh` 会在第 1 步就报「必须是 x86_64 Linux」并退出，
  这是预期行为——请换一台 x86_64 Linux，或另备一台 x86_64 构建机。
- **Android SDK**：`platform-tools`、`platforms;android-34`、`build-tools;34.0.0`。
- **JDK 17**。
- **Gradle wrapper**：**仓库根就是 Gradle 工程根**（`settings.gradle.kts` 里
  `include(":app")`，`gradle.properties` 也在根目录），但仓库里没有提交 wrapper；
  先在这里生成一次：
  `cd <仓库根> && gradle wrapper --gradle-version 8.1.1`。
  产物目录仍然是 `app/build/outputs/apk/<变体>/`。
  （`scripts/build-apk.sh` 优先在仓库根找 `gradlew`，也兼容把工程根放在 `app/` 的布局。）
- 磁盘：只做打包约需 10 GB；**若自己编译 Chromium 另需约 100 GB 与 2-4 小时**。
- 目标设备：**已 root**（Magisk 或 KernelSU）、Android 10+（API 29+，需要 `ActivityView`）。

```bash
# 环境变量示例（按自己的路径改）
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64

# 确认三件套
uname -m          # 必须是 x86_64
java -version     # 必须是 17.x
adb version
```

---

## 2. 步骤① 准备 Chromium APK

`app/src/main/assets/chromium/browser.apk`：App 首次启动会把它复制到 `cacheDir`，
再用 `su` 执行 `pm install -r --user 0` 静默安装，然后用 `ActivityView` 把这个独立的
Chromium 拉进 VirtualDisplay 渲染 Web UI。三种来源：

> **硬性约束（很容易踩）**：`app/src/main/java/com/dshago/ChromiumProvisioner.kt` 里写死了
> `PKG = "org.chromium.chrome.browser"`，安装后通过
> `getLaunchIntentForPackage(PKG)` 判断「装好了没有」。
> 因此你放进 assets 的 APK **必须**是 applicationId 为
> `org.chromium.chrome.browser` 的 Chromium 构建；换成一个改了包名的 FOSS 构建，
> 判断会永远为 false —— 表现是每次启动都重复静默安装，并且 `ActivityView` 找不到
> Activity 而回落系统 WebView。要么用包名匹配的构建，要么同时改
> `ChromiumProvisioner.PKG`（`EmbeddedChromium` 复用同一个常量，改一处即可）。

### 来源 A：自编 Chromium（`chrome_public_apk`）

最干净、版本可控，但需要一整棵 Android 源码树与 depot_tools（**约 100 GB、2-4 小时**）。
在已同步好源码树的机器上：

```bash
# 在 Android 源码树根目录执行
source build/envsetup.sh
lunch aosp_arm64-userdebug
# 只构建 Chrome 的 public APK 目标
autoninja -C out/Release chrome_public_apk
# 产物位置随分支而异，典型为：
ls -l out/Release/apks/ChromePublic.apk
```

```bash
# 放进工程（把路径换成你实际的产物路径）
cd /path/to/dsh-ago
mkdir -p app/src/main/assets/chromium
cp /path/to/out/Release/apks/ChromePublic.apk app/src/main/assets/chromium/browser.apk
ls -l app/src/main/assets/chromium/browser.apk   # 必须是有效 APK，不能是 0 字节
```

### 来源 B：合规的 FOSS 构建产物

使用第三方已编译好的自由软件 Chromium 分支产物（例如各 FOSS Android 发行版内置的
Chromium 系浏览器 APK）。**许可证与再分发条款需要你自己核对**：Chromium 本体是
BSD 系许可，但预编译产物常捆绑商标、编解码器、专有二进制等，能否随你的 App 分发
由你负责判断（见 [KNOWN-LIMITS](KNOWN-LIMITS.md)）。放法与来源 A 相同。

### 来源 C：兜底——不内嵌，降级系统 WebView

把 `app/src/main/assets/chromium/browser.apk` 留空（或干脆不放），App 会走降级路径：
`EmbeddedChromium` 拉起失败时，`MainActivity` 用系统 WebView 直接嵌入同一个
`http://127.0.0.1:8080`。

- 优点：APK 体积大幅下降、无需静默安装、无 Chromium 许可问题。
- 代价：WebView 版本随 ROM 走，`ActivityView`/多窗口相关的行为与独立 Chromium 不一致，
  UI 兼容性不保证。

`scripts/build-apk.sh` 在来源 C 下仍会因缺少该文件而**报错退出**——这是故意的：脚本要求
两种产物齐备，若要主动走降级路径，请自行删除该检查或跳过脚本直接调 `gradlew`
（脚本打印的提示里也写了这一点）。

---

## 3. 步骤② 准备 aarch64 node 二进制

`app/src/main/assets/runtime/node`：设备上真正运行 `server/start.js` 的解释器。

硬约束（已核对 `vendor/deepseek-ai/dsh/package.json` 与 `lib/bin.js`）：

- `engines.node` 为 **`^24.22.3 || >=26.13.1`**；
- `lib/bin.js` 依赖 **`import.meta.main`** 判断自己是否为入口；低于该版本的 node 会
  「启动后什么都不做」，表现为服务端静默退出。

```bash
# 取 Node.js 官方发行版的 linux-arm64（glibc）tarball，版本须满足 ^24.22.3 或 >=26.13.1
tar -xJf node-v24.22.3-linux-arm64.tar.xz
cd /path/to/dsh-ago
mkdir -p app/src/main/assets/runtime
cp node-v24.22.3-linux-arm64/bin/node app/src/main/assets/runtime/node
chmod 755 app/src/main/assets/runtime/node

# 校验：必须是 ELF，且 e_machine=183（AArch64）。62 表示 x86_64，说明拿错了架构。
od -An -tx1 -j 0 -N 4  app/src/main/assets/runtime/node   # 期望 7f 45 4c 46
od -An -tu1 -j 18 -N 1 app/src/main/assets/runtime/node  # 期望 183
```

注意事项：

- **不要用 musl（Alpine）版本**：Android 上没有 glibc 之外的那套运行时约定，musl 版
  node 会直接因缺库失败。官方 `linux-arm64` 是 glibc 版，可用。
- 只放 `node` 这一个文件即可。若希望设备上还能跑 npm（用于步骤④的可选方案），
  把官方 tarball 里的 `lib/node_modules/npm/` 一并带上，见步骤④。
- 不要放 x86_64 版（宿主机能跑，设备上会报 `cannot execute binary file`）。

---

## 4. 步骤③ 准备 vendor（已随仓库提供）

`vendor/deepseek-ai/` 下是 DSH 全部 **370 个已发布包**（MIT，主版本 `0.2.3-alpha.3`），
`vendor/deepseek-ai/dsh/lib/bin.js` 就是 DSH CLI 入口。**这一步不需要你做任何事**，
但必须知道它的两个特性，否则会误判步骤④：

1. 目录名就是去掉 scope 的包名（`vendor/deepseek-ai/dsh-client-ui-chat/` 对应
   `@deepseek-ai/dsh-client-ui-chat`），370 个目录与 370 个包名一一对应（已核对，无不一致）。
2. 每个包的 `package.json` 里，DSH 内部依赖写的是 pnpm 工作区协议
   （形如 `"@deepseek-ai/dsh-base": "workspace:*"`）。用普通 Node 解析时，这层关系**不会**
   自动生效——必须有 `node_modules` 把裸包名 `@deepseek-ai/*` 指到真实目录，见步骤④。
3. 有 **6 个包不在仓库里**（都是发布时按平台裁剪掉的）：`@deepseek-ai/dsh-cua-macos`、
   `@deepseek-ai/dsh-cua-windows`、`@deepseek-ai/libreoffice-kit`、
   `@deepseek-ai/node-addon-system-darwin-arm64`、`@deepseek-ai/node-addon-system-darwin-x64`、
   `@deepseek-ai/node-addon-system-linux-x64`。其中前 5 个是 `optionalDependencies`，
   平台不匹配时本来就允许缺失；**`@deepseek-ai/libreoffice-kit` 是 `dsh-office-kit` 的
   必需依赖**，一旦加载到 `dsh-office-kit` 就会因解析失败而中断启动。
   好消息：适配本工程的 `@deepseek-ai/node-addon-system-linux-arm64` **在**仓库里。

---

## 5. 步骤④ 依赖准备（最容易失败的一步）

DSH 的启动器会**遍历整棵依赖树**并读取每个 `package.json`
（`dsh-app-boot` 的 `collectInstallationScopePackages`）：任何一层依赖解析不到，
进程就会带诊断信息直接退出。所以下面三件事必须都做完。

### 5.1 为 `@deepseek-ai/*` 建软链接（设备侧做，不在 APK 里做）

APK 的 `assets` 是 zip 条目，**无法携带符号链接**；而把 370 个包复制进
`node_modules/@deepseek-ai/` 会让 APK 又胖约 103 MB。做法是在设备上用软链接建立解析入口，
`scripts/init-root.sh` 已经实现了这一步（`link_vendor()`），开机执行一次即可：

```bash
# 设备上（root）
su -c 'sh /data/local/tmp/dsh-ago/scripts/init-root.sh'
# 结果：/data/local/tmp/dsh-ago/node_modules/@deepseek-ai/<包名> 是指向
#       /data/local/tmp/dsh-ago/vendor/deepseek-ai/<包名> 的绝对路径软链接（370 个）
ls /data/local/tmp/dsh-ago/node_modules/@deepseek-ai | wc -l   # 期望 370
```

解析路径说明：软链接指向 `vendor/...` 的真实目录，Node 默认按真实路径向上找
`node_modules`，因此最终还是落在 `/data/local/tmp/dsh-ago/node_modules` 上——
**外部依赖只需要装一份。**

### 5.2 安装 58 个外部依赖

`vendor/` 里的包引用了 **58 个不同的外部 npm 包**（`zod` 被 86 个包引用，其余如
`yaml`、`commander`、`semver`、`koffi`、`undici`、`@xterm/headless` 等）。它们不在仓库里，
必须安装。下面这条命令按 `vendor/` 的 `package.json` 汇总出依赖清单并安装到
一个中转目录，之后再整体搬进 assets：

```bash
cd /path/to/dsh-ago
export REPO="$PWD"
mkdir -p /tmp/dsh-ago-deps && cd /tmp/dsh-ago-deps

# 1) 汇总 vendor 中所有非 @deepseek-ai 的依赖（同名取并集，范围用 "||" 连接），
#    写成一个中转 package.json —— 用文件而不是命令行参数，避免包名里的空格被 shell 拆开
python3 - <<'PY'
import json, os
root = os.path.join(os.environ['REPO'], 'vendor/deepseek-ai')
ranges = {}
for d in sorted(os.listdir(root)):
    p = os.path.join(root, d, 'package.json')
    if not os.path.exists(p):
        continue
    j = json.load(open(p))
    for name, rng in list(j.get('dependencies', {}).items()) + list(j.get('optionalDependencies', {}).items()):
        if name.startswith('@deepseek-ai/'):
            continue
        ranges.setdefault(name, set()).add(rng)
manifest = {
    'name': 'dsh-ago-deps',
    'private': True,
    'dependencies': {n: ' || '.join(sorted(rs)) for n, rs in sorted(ranges.items())},
}
json.dump(manifest, open('package.json', 'w'), indent=2, ensure_ascii=False)
print('外部依赖数量：', len(manifest['dependencies']))   # 期望输出 58
PY

# 2) 目标平台是设备的 aarch64，不是构建机：用 --cpu/--os 覆盖可选依赖的平台判定，
#    让 npm 拉取 linux-arm64 的原生产物（例如 koffi 的预编译二进制）。
npm install --cpu=arm64 --os=linux

# 3) server 自身的两个纯 JS 依赖装进同一棵树，省一份 node_modules
npm install --cpu=arm64 --os=linux ws@^8.18.0 http-proxy@^1.18.1

# 4) node-pty 是原生模块、没有 Android 预编译产物：先只放源码，
#    用 --ignore-scripts 跳过在构建机上编译出宿主架构二进制（那在设备上没用），
#    真正的编译留给设备侧，见下文。
npm install --cpu=arm64 --os=linux --ignore-scripts node-pty@^1.0.0

ls node_modules | head
```

可能出现的麻烦：

- `npm install` 若报版本冲突，按报错逐条把生成出来的 `package.json` 里对应的范围放宽；
  不要手改单个包，改完重跑一遍生成脚本再装。
- 原生模块（`koffi`、`node-pty`）与平台强相关。`koffi` 通常自带包括 linux-arm64 在内的
  预编译二进制，`--cpu=arm64 --os=linux` 后请**逐个确认**产物里是 arm64 而不是 x86_64：
  ```bash
  # 挑出所有编译出的 .node，检查 ELF 架构（183 = AArch64，62 = x86_64）
  find /tmp/dsh-ago-deps/node_modules -name '*.node' -print0 | while IFS= read -r -d '' f; do
    printf '%s -> e_machine=%s\n' "$f" "$(od -An -tu1 -j 18 -N 1 "$f" 2>/dev/null | tr -d ' ')"
  done
  ```
- **`node-pty` 没有 Android 预编译产物**，这是本工程最硬的一处风险：
  `server/start.js` 在**文件顶层** `require('node-pty')`，加载失败会让**整个服务端**起不来
  （不是只少一个终端面板）。**已知一个有效的编译技巧**：node-gyp 默认会去下载 node 头文件，
  在离线/容器环境里常报 `make: No rule to make target ... include/node/common.gypi`；
  用本机 node 的头文件即可绕开（`server/` 的离线冒烟就是这么编出来的，见
  [VERIFY](VERIFY.md)）：

  ```bash
  # 用当前 node 安装目录里的头文件编译原生模块（node 直呼其版本需要匹配）
  npm_config_nodedir=/path/to/node-v24.22.3-linux-arm64 npm install node-pty@^1.0.0
  ```

  其余应对（按成本排序）：
  1. **在设备上编译**（需要有 python3、make、g++ 或 NDK 工具链，用与设备同版本的 node headers）：
     ```bash
     # 设备上，root；把 npm 也随 assets 带上时才用得上
     cd /data/local/tmp/dsh-ago && ./node npm/bin/npm-cli.js rebuild node-pty --build-from-source
     ```
  2. 换用与设备上的 node 版本一致的 headers，在构建机上用 Android NDK 交叉编译。
  3. 放弃 PTY：把 `require('node-pty')` 改成 `su -c` + 普通管道（可执行命令但失去
     交互式行编辑与 TTY 语义）。**改 `server/` 不在本文档范围内**，请由该目录的负责人决定。
     这是已知缺口，见 [KNOWN-LIMITS](KNOWN-LIMITS.md)。

### 5.3 自检（在构建机上就能做）

```bash
# 语法自检：必须全部通过
node --check server/start.js
node --check server/panel.js

# 依赖解析自检：把链接农场搭到构建机上模拟一次（用软链接即可，不必拷文件）
mkdir -p /tmp/dsh-ago-deps/node_modules/@deepseek-ai
for d in vendor/deepseek-ai/*/; do
  n="$(basename "$d")"
  ln -sfn "$PWD/$d" "/tmp/dsh-ago-deps/node_modules/@deepseek-ai/$n"
done

# 用 dsh 的入口做一次「解析整个依赖树」的预演（不会真的起服务，只做 compose）
DSH_HOME=/tmp/dsh-ago-probe node vendor/deepseek-ai/dsh/lib/bin.js \
  --profile web --dump-config >/tmp/probe.yml
echo "exit=$?"; head -20 /tmp/probe.yml
```

更贴近真实的做法是在设备上执行（App 释放完 assets、装好依赖之后）：

```bash
su -c 'cd /data/local/tmp/dsh-ago && ./node vendor/deepseek-ai/dsh/lib/bin.js --profile web --dump-config | head -30'
```

解析有缺口时，这里会明确打印缺哪个包名——按提示补依赖即可。

### 5.4 终端静态资源（xterm）

`server/start.js` 会注入 `/__dsh/xterm.css`、`/__dsh/xterm.js`、`/__dsh/fit.js` 与
`/__dsh/panel.js`，前三者来自 `server/static/`（缺失时终端面板是空白块，
但**不影响**服务端启动）。`server/static/README.md` 给了获取方式：

```bash
mkdir -p /tmp/dsh-term-assets && cd /tmp/dsh-term-assets
npm pack xterm@5
npm pack xterm-addon-fit
tar -xzf xterm-5.*.tgz && mv package xterm-package
tar -xzf xterm-addon-fit-*.tgz && mv package fit-package
cp xterm-package/lib/xterm.js /path/to/dsh-ago/server/static/xterm.js
cp xterm-package/css/xterm.css /path/to/dsh-ago/server/static/xterm.css
cp fit-package/lib/xterm-addon-fit.js /path/to/dsh-ago/server/static/fit.js
```

---

## 6. 步骤⑤ 放 assets

把步骤①-④ 的产物按下面的布局放好。App 的资产释放器会把
`assets/runtime/` 下的内容**原样**释放到 `/data/local/tmp/dsh-ago/`：

> **入口放哪里，取决于 App 怎么拉起 node（这里必须先对齐）**：
> `app/src/main/java/com/dshago/RootNodeLauncher.kt` 当前执行的命令是
> `cd /data/local/tmp/dsh-ago && nohup ./node start.js ...`，即它要的是
> **工作目录根下的 `start.js`**；而 `server/start.js` 里 `STATIC_DIR`、`PANEL_PATH`
> 都是相对 `__dirname` 定位的，所以 `static/` 与 `panel.js` 也必须平铺在同一个目录。
> 下面的命令按**当前 App 的实际命令**放；若你把 App 改成
> `./node server/start.js`，则保留 `runtime/server/` 子目录结构即可（两者不会同时生效，
> 见第 10 节的排错表）。

```bash
cd /path/to/dsh-ago
mkdir -p app/src/main/assets/runtime

# node 与 Chromium（步骤①②）
cp /path/to/node-v24.22.3-linux-arm64/bin/node app/src/main/assets/runtime/node
mkdir -p app/src/main/assets/chromium
cp /path/to/ChromePublic.apk app/src/main/assets/chromium/browser.apk

# server：按 App 的 `./node start.js` 平铺放到 runtime 根
rm -rf app/src/main/assets/runtime/start.js app/src/main/assets/runtime/panel.js \
       app/src/main/assets/runtime/static app/src/main/assets/runtime/server
cp server/start.js   app/src/main/assets/runtime/start.js
cp server/panel.js   app/src/main/assets/runtime/panel.js
cp -a server/static  app/src/main/assets/runtime/static

# vendor（原样拷贝）
rm -rf app/src/main/assets/runtime/vendor
cp -a vendor app/src/main/assets/runtime/vendor

# 外部依赖 + server 依赖（步骤④，注意不要拷 @deepseek-ai 目录：那由 init-root.sh 在设备上链接）
rm -rf app/src/main/assets/runtime/node_modules
cp -a /tmp/dsh-ago-deps/node_modules app/src/main/assets/runtime/node_modules

# 设备侧脚本也带上，方便 init-root.sh 预启动
mkdir -p app/src/main/assets/runtime/scripts
cp -a scripts/init-root.sh app/src/main/assets/runtime/scripts/
```

最终 assets 树（对应设备路径）：

```text
app/src/main/assets/                        ->（释放后）设备路径
  chromium/browser.apk                      -> 首次启动静默安装的 Chromium APK（不进工作目录）
  runtime/node                              -> /data/local/tmp/dsh-ago/node
  runtime/start.js                          -> /data/local/tmp/dsh-ago/start.js（= server/start.js）
  runtime/panel.js                          -> /data/local/tmp/dsh-ago/panel.js（= server/panel.js）
  runtime/static/{xterm.js,xterm.css,fit.js} -> /data/local/tmp/dsh-ago/static/...
  runtime/vendor/deepseek-ai/<370 个包>      -> /data/local/tmp/dsh-ago/vendor/deepseek-ai/...
  runtime/node_modules/<58 个外部包 + ws/node-pty/http-proxy>
                                            -> /data/local/tmp/dsh-ago/node_modules/...
  runtime/scripts/init-root.sh              -> /data/local/tmp/dsh-ago/scripts/init-root.sh
```

三点必须注意：

1. **`node_modules/@deepseek-ai/` 不要放进 assets**：符号链接进不了 assets，复制真实目录会白白
   增加约 103 MB。这一层由 `scripts/init-root.sh` 在设备上建立（幂等，可重复执行）。
2. **`.gitignore` 里的 `node_modules/` 会让 `app/src/main/assets/runtime/node_modules/`
   无法提交**。这是有意为之（依赖不该进版本库）：每次干净检出后都要**重新执行步骤④**
   再构建，否则打出来的 APK 会在设备上因缺依赖而起不来。APK 构建读的是工作区文件，
   未提交不影响构建，只影响复现。
3. **`app/` 里已经有两个 `.gitkeep`**（`assets/chromium/.gitkeep`、`assets/runtime/.gitkeep`）
   用来保住空目录，不需要删。

---

## 7. 步骤⑥ 构建 APK

```bash
cd /path/to/dsh-ago
scripts/build-apk.sh --check-only   # 先预检：架构/SDK/JDK/gradlew/两个外部产物
scripts/build-apk.sh                # 预检通过后在工程根执行 ./gradlew assembleRelease
```

脚本会检查并明确报错的内容：构建机架构、`ANDROID_HOME`（或 `app/local.properties` 的
`sdk.dir`）、JDK、`gradlew`（仓库根优先）、`assets/chromium/browser.apk`、
`assets/runtime/node` 的 ELF 架构（183=AArch64 / 62=x86_64）。

手动等价命令：

```bash
cd /path/to/dsh-ago            # 仓库根就是 Gradle 工程根（include(":app")）
./gradlew assembleRelease      # 或 ./gradlew assembleDebug 做快速验证
ls -lh app/build/outputs/apk/release/
```

**签名**：`app/build.gradle.kts` 当前**没有**配置 `signingConfig`，所以 Release 变体产出的是
`app-release-unsigned.apk`，**无法直接 `adb install`**。自用签名可以这样补：

```bash
# 生成自签名密钥（口令自定）
keytool -genkeypair -v -keystore dsh-ago.jks -alias dshago \
  -keyalg RSA -keysize 2048 -validity 3650 -storepass changeit -keypass changeit \
  -dname "CN=dsh-ago, OU=dev, O=unofficial, L=, S=, C=CN"

BT="$ANDROID_HOME/build-tools/34.0.0"
"$BT/zipalign" -p -f 4 \
  app/build/outputs/apk/release/app-release-unsigned.apk \
  app/build/outputs/apk/release/app-release-aligned.apk
"$BT/apksigner" sign --ks dsh-ago.jks --ks-pass pass:changeit \
  --out app/build/outputs/apk/release/app-release.apk \
  app/build/outputs/apk/release/app-release-aligned.apk
```

---

## 8. 步骤⑦ 安装到设备

```bash
adb devices                      # 确认设备在线
adb install -r app/build/outputs/apk/release/app-release.apk
# 300-400 MB 的包，安装耗时可能数分钟；设备空间不足会 INSTALL_FAILED_INSUFFICIENT_STORAGE
```

如果 App 是首次安装且需要开机自动化，把初始化脚本放到 Magisk/KernelSU 的
`service.d`（详见 `scripts/init-root.sh` 头部注释）：

```bash
adb push scripts/init-root.sh /data/local/tmp/init-root.sh
adb shell su -c 'mkdir -p /data/adb/service.d && cp /data/local/tmp/init-root.sh /data/adb/service.d/ && chmod 0755 /data/adb/service.d/init-root.sh'
adb shell su -c 'sh /data/adb/service.d/init-root.sh'   # 立即执行一次，不必等重启
```

也可以不装 service.d，直接手工触发：

```bash
adb shell su -c 'sh /data/local/tmp/dsh-ago/scripts/init-root.sh'
```

---

## 9. 步骤⑧ 首次启动验证清单

按顺序逐项确认。命令在主机上执行，`su -c '...'` 表示设备上的 root 侧命令。

### 9.1 授权与工作目录

```bash
# 1) 首次点开 App 会弹 su 授权（Magisk/KernelSU）：必须选「允许」并记住授权
adb shell su -c 'id'                                  # 期望 uid=0(root) gid=0(root)
adb shell su -c 'getenforce'                          # 期望 Permissive（init-root.sh 已 setenforce 0）
adb shell su -c 'ls -ld /data/local/tmp/dsh-ago'      # 期望存在，权限 drwxrwxrwx
adb shell su -c 'ls /data/local/tmp/dsh-ago'          # 期望有 node、start.js、panel.js、static、vendor
```

### 9.2 内嵌 Chromium 是否装上

```bash
# ChromiumProvisioner 会把 assets 里的 browser.apk 复制到 cacheDir 再 pm install -r --user 0
# 期望看到 org.chromium.chrome.browser（包的 applicationId 必须与 ChromiumProvisioner.PKG 一致）
adb shell su -c 'pm list packages | grep -i -E "chromium|chrome"'
adb shell su -c 'cmd package resolve-activity --brief org.chromium.chrome.browser'
```

若这一步失败，App 会降级为系统 WebView（见步骤①来源 C），界面仍然可用，
但不再是独立 Chromium。

### 9.3 服务端起来了吗

```bash
adb shell su -c 'pgrep -f start.js'                        # 期望有 pid（App 与 init-root.sh 都用这个匹配）
adb shell su -c 'netstat -tlnp 2>/dev/null | grep -E "7070|8080|8081"'
#   期望：三个监听都在 127.0.0.1（不得是 0.0.0.0）
# 日志分两处，看哪一处取决于谁启动了服务：
#   * App 自己拉起的（RootNodeLauncher.kt）：/data/local/tmp/dsh-ago/dsh.log 与 dsh.pid
#   * init-root.sh 预启动的：            /data/local/tmp/dsh-ago/logs/server.log
adb shell su -c 'tail -30 /data/local/tmp/dsh-ago/dsh.log'
adb shell su -c 'tail -30 /data/local/tmp/dsh-ago/logs/server.log'
#   期望看到「反向代理已监听」「PTY WebSocket 已监听」两行
```

### 9.4 反向代理与注入

任务要求的健康检查命令（**必须在终端里原样可复制**）：

```bash
adb shell su -c 'curl -s http://127.0.0.1:8080/health'
```

期望与判读（**这里有一条已知不一致，请按下面的判定读结果**）：

- 返回 `200` 且是健康响应 → 健康端点就绪。
- 返回上游的 `404`（例如 DSH 的页面或 JSON 错误）→ **反向代理工作正常，但当前没有 `/health`
  端点**。已核对：`vendor/deepseek-ai/` 的全部 `lib/` 里没有 `/health` 路由，
  `server/start.js` 也没有实现它；所以这条命令在当前代码上**很可能就是 404**。
  此时用下面两条替代判定：

```bash
# 反代是否真的在服务：应返回 200 且正文是 HTML
adb shell su -c 'curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/'

# 注入是否生效：应 >=1（server/start.js 在 </body> 前插入了 window.__TERM_TOKEN__
adb shell su -c 'curl -s http://127.0.0.1:8080/ | grep -c "__TERM_TOKEN__"'

# 终端静态资源是否就位（xterm.js/xterm.css/fit.js）：应 200
adb shell su -c 'curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/__dsh/xterm.js'
adb shell su -c 'curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/__dsh/panel.js'
```

### 9.5 终端面板拿到 root（端到端）

App 界面底部有悬浮按钮「❯_」：

1. 点它 → 底部面板展开，出现终端；
2. 在终端里输入：
   ```bash
   id
   ```
3. **期望输出 `uid=0(root) gid=0(root)`**（`server/start.js` 用
   `pty.spawn('su', ['-c', 'bash -l'])` 起的就是 root shell）。
4. 顺手确认 WebSocket 的 token 防线：

```bash
# 不带 token 必须被拒（应看到连接被关闭，4001 Invalid token）
adb shell su -c 'curl -s -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  http://127.0.0.1:8081/term | head -5'
```

### 9.6 存活与清理

```bash
# 电池优化白名单（init-root.sh 里执行过 cmd deviceidle whitelist +com.dshago）
adb shell su -c 'cmd deviceidle whitelist' | grep -i dshago
adb shell su -c 'dumpsys deviceidle whitelist' | grep -i dshago
```

---

## 10. 排错对照表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Cannot find module '@deepseek-ai/dsh-base'`（或其它 `@deepseek-ai/*`） | `node_modules` 链接农场没建 | 重跑 `scripts/init-root.sh`，检查 `node_modules/@deepseek-ai/` 下有 370 个链接 |
| `Cannot find module 'zod'` / `'yaml'` / `'koffi'` | 58 个外部依赖没装，或没进 assets | 回到步骤 5.2、步骤⑤ 重新打包 |
| 服务端起来后什么都不做、静默退出 | node 版本低于 `^24.22.3`（`import.meta.main` 不存在） | 换 node（步骤②） |
| `cannot execute binary file` / `Invalid ELF` | 放了 x86_64 或 musl 版 node | 用 `od` 校验 `e_machine=183`，并确认是 glibc 版 |
| `error while loading shared libraries` | node 用了 musl 版本 | 换官方 linux-arm64 glibc 版 |
| `Cannot find module 'node-pty'` / 原生模块报错 | node-pty 没有 Android 预编译，且它在 `start.js` 顶层被 require | 见 5.2 的三种应对；这时**整个服务端**都起不来 |
| 页面 502 Bad Gateway | dsh 子进程没起来 | 看 `dsh.log` / `logs/server.log` 里 dsh 子进程的报错 |
| dsh 子进程 ENOENT，或日志里出现 `.../vendor/deepseek-ai/lib/bin.js` | **App 启动 node 时没有设置 `DSH_VENDOR`**，`server/start.js` 用默认值拼出了少一层 `/dsh` 的路径 | 用 `scripts/init-root.sh` 预启动（它会传正确的 `DSH_VENDOR=.../vendor/deepseek-ai/dsh`，App 随后因 `pgrep -f start.js` 命中而跳过自己那次启动）；长期修法是把 `RootNodeLauncher` 加上该环境变量，或让 `start.js` 拼接 `dsh/lib/bin.js` |
| 日志报找不到 `start.js` 或入口 | 入口放置与 App 的命令不匹配 | App 当前执行 `./node start.js`，需要 `assets/runtime/start.js`；若你保留了 `runtime/server/start.js`，请把 App 改成 `./node server/start.js`（见步骤⑤） |
| 每次启动都重新静默安装 Chromium，`ActivityView` 仍回落 WebView | 内置 APK 的 applicationId 不是 `org.chromium.chrome.browser` | 换包名匹配的 Chromium 构建，或改 `ChromiumProvisioner.PKG`（见步骤①的硬性约束） |
| 端口被占用 | 7070/8080/8081 被别的进程占了 | `pgrep -f start.js` 后 kill，或改端口（改端口要同时改 `start.js` 与应用侧约定） |
| 待机一段时间后终端断开 | 云手机/厂商后台清理 | 见 [KNOWN-LIMITS](KNOWN-LIMITS.md)，白名单 + 厂商后台白名单 |

---

## 附：本仓库的构建相关文件

```text
scripts/init-root.sh     设备侧 root 初始化（SELinux/目录/权限/白名单/链接/预启动）
scripts/build-apk.sh     构建机侧预检 + gradlew 封装
docs/BUILD.md            本文
docs/KNOWN-LIMITS.md     诚实的代价与限制清单
app/                     Android 工程（Kotlin，包名 com.dshago）
  src/main/assets/         runtime 资产（node/start.js/static/vendor/node_modules）
server/                  Node 服务端（start.js 反代+注入、panel.js 终端面板）
vendor/deepseek-ai/      370 个 DSH 已发布包（MIT）
settings.gradle.kts       Gradle 工程根（include(":app")），gradlew 需自行生成
LICENSE / NOTICE         第三方代码许可证与来源声明
```
