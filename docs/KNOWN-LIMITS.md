# 已知限制与代价（诚实清单）

这份文档不推销这个方案，只把代价写清楚。**如果你不能接受这里的任何一条，
就不要把它装到你在意数据的设备上。** 相关操作步骤见 [BUILD](BUILD.md)。

---

## 0. 一句话总结

这是一个 **需要 root、需要 SELinux 降级、APK 300-400 MB、
并且会让同机所有 App 都能从本机 HTTP 端口拿到 dsh 鉴权 cookie** 的方案
（终端能力来自 dsh 官方内置终端，见 0.1）。它能用，但它牺牲的安全边界比一般 App 大得多。

---

## 0.1 终端实现变更（2026-12-09）：改用官方内置终端，不再自研

早先版本自己实现了一个注入式终端：`server/start.js` 在官方页面 `</body>` 前注入
`window.__TERM_TOKEN__` + xterm 资源 + `server/panel.js`，并提供 `/__dsh/*` 静态服务与
**8081 端口的 root PTY WebSocket**。

现在这套实现**已整体删除**（`server/panel.js`、`server/static/`、`server/test/term-bench.mjs`；
`server/start.js` 不再注入、不再提供 `/__dsh/*`、不再监听 8081），终端改用 DSH 官方内置插件：
`dsh-terminal`、`dsh-terminal-bash`、`dsh-terminal-panel`、`dsh-client-ui-sidebar-terminal`、
`dsh-tool-terminal`、`dsh-api-terminal-controller`（均随 `vendor-current` 的 `0.2.3-alpha.4`
下发，并在 `@deepseek-ai/dsh-web-app/cordis.patch.yml` 里默认启用）。

对本文各节的影响：第 2 节第 1 条、第 3 节、第 5 节第 1 条、第 7 节、第 9 节的端口条、
第 10 节均已按新实现更新；旧的自研终端性能记录见 [TERM-PERF](TERM-PERF.md)（已标记为历史）。
**注意：官方终端在浏览器里是否真的可见可交互，本机无 GUI，未验证。**

---

## 1. 体积与分发：APK 约 300-400 MB

体积来自四块：内嵌 Chromium APK、370 个 DSH 包（约 103 MB）、aarch64 node 二进制、
外部依赖（含 server 侧依赖）。压缩后仍然在 **300-400 MB** 量级。

后果：

- **无法走应用商店的常规分发**。主流商店对单个 APK 的体积上限（通常 100-200 MB 级）
  远低于此；即便走 App Bundle，也超出 base 模块上限。
- 更关键的是政策问题：包内携带**可执行二进制**（node）与**静默安装其它 APK**（Chromium）
  以及 **root shell** 的能力，属于商店安全政策明确限制的行为。**这个 App 实质上不适合
  上架任何商店**，只能自签、自行侧载。
- `adb install` 与设备内部安装都要数分钟；低存储设备会
  `INSTALL_FAILED_INSUFFICIENT_STORAGE`。
- 每次升级都要重新打包整包（没有增量更新机制）。

```bash
# 打包后先看体积，再决定是否继续
ls -lh app/build/outputs/apk/release/
du -sh app/src/main/assets/runtime/*
```

---

## 2. 权限与安全后果：root shell（官方终端）+ 关闭沙箱 + SELinux 降级

这是本项目最重的代价，四个层面叠加：

1. **终端 = root 命令执行**：本项目**不再自建 PTY**（自研的 8081 PTY 与注入面板已删除）。
   终端由 dsh 官方内置插件提供（`dsh-terminal` 等），shell 以 **dsh 进程的身份**运行；
   本工程里 dsh 以 root 启动，因此侧边栏终端仍是**完全的 root 权限**。
   与旧实现的关键差别：不再有一条「8081 + 随机 token」的独立 root 通道，
   终端访问收敛到 dsh 自身的鉴权（8080 上下发的 `dsh-auth-*` cookie）。
   *（官方终端是否受 DSH 审批机制约束、shell 具体以何种身份/方式启动，本机无 GUI，未实测。）*
2. **关闭 Chromium 沙箱**：为了让内嵌 Chromium 在 root / `ActivityView` 环境下稳定启动，
   本工程以 **`--no-sandbox`（或等价地禁用渲染器沙箱）** 为设计前提
   （以 `app/` 的最终启动参数为准；若实现改为保留沙箱，这一条的强度相应下降）。
   后果是：渲染进程一旦被攻破（恶意页面、被注入的 HTML/Markdown、恶意的 DSH 插件），
   攻击面直接落到 App 进程，而该进程同时持有 root 能力与 root PTY——
   **浏览器侧的一个 XSS 就可能升级为 root 命令执行**。
3. **SELinux 设为 permissive**：`scripts/init-root.sh` 执行 `setenforce 0`，这是**全局**的，
   不只影响本 App：设备上任何其它 App 都受益于降级后的策略。这是把整机的隔离强度
   降了一档来换本工程的可用性。
4. **工作目录 `chmod 777`**：`/data/local/tmp/dsh-ago` 对同机所有 App 可读写。
   这意味着 DSH 的配置、会话数据、日志，乃至运行时的可执行文件都在别人的可写范围内——
   同机任意 App 都能替换 `vendor/` 里的 JS 或 `node_modules` 里的依赖，
   从而在你下次启动时以 root 身份执行任意代码。

还有一点常被忽略：**DSH 的 Web UI 自身就跑在这个页面里**，而我们的反代会把
dsh 鉴权 cookie 发给任何请求 8080 的本机进程（见第 3 节）。因此「能把页面渲染出来」
与「能拿到 root shell」之间只隔一次请求。

---

## 3. 本机端口与 token：同机其它 App 可绕过

三个端口都只绑 `127.0.0.1`，**不暴露到局域网**，这是对的。但在 Android 上，
`127.0.0.1` 并用 **不是** 进程隔离边界：**同一台设备上的任何 App 都能连本机回环端口**。

现实推论（基于 2026-12-09 的 `server/start.js` 实测行为）：

- 8080 的反代会在请求**没有 `dsh-auth-*` cookie** 时自动补上 dsh 的 token，
  dsh 随即 303 下发 `dsh-auth-*` cookie。**这个补 token 的过程对请求方没有任何身份校验。**
- 于是**同机任意 App 只要请求一次 `8080/` 并保存 cookie，就拿到了与浏览器同等的
  dsh 会话凭据**——包括官方 Web UI 的全部能力，其中就有官方终端（root shell）。
- 与旧实现相比，**token 不再明文出现在页面里**（实测页面 0 次 `__TERM_TOKEN__`），
  「读一次页面就抄走 token」这条路径已消失；但「谁都能从 8080 拿到 cookie」这条依然成立。
  换句话说：防线从「页面里的 token」变成了「dsh 自己的 cookie 校验」，
  而 dsh 的 cookie 对我们的反代客户端是**自动发放**的。

因此「token 是唯一防线」这句话要按下面理解：

- 对**局域网/远端**：确实只绑回环 + token，能挡住。
- 对**同一台设备上的其它 App**：cookie 这道防线实质不起作用（反代替它们补 token）。
  真正在起作用的其实是「设备上没装恶意 App」这一假设。

```bash
# 任何本机进程都能这样拿到 dsh 会话 cookie（这也是攻击者能拿到终端的原因）
adb shell su -c 'curl -s -D - -o /dev/null http://127.0.0.1:8080/ | grep -i set-cookie'
# 输出含 dsh-auth-… 即说明凭据对任何能访问 8080 的进程可见
# 旧自查命令（在 8080 页面里 grep __TERM_TOKEN__）已失效：页面里不再有 token
```

缓解方向（都需要改代码，**不在本仓库当前实现里**）：

- 给 `8080` 的反代加一条独立鉴权（例如要求一个只存在 App 私有目录、权限 0700 的
  header/文件凭证），并且**不要把 token 注入到任何 8080 的响应里**——改为由
  App 通过受保护的通道（如 `ActivityView` 的 JS 注入或本地 socket）交付给页面；
- 或让 dsh 鉴权 cookie 与服务端进程的生命周期绑定，并限制 `8080` 只接受来自
  内嵌 Chromium 进程的请求（这在 Android 上很难做干净）；
- 或接受这一点：同机任何 App 都能拿到 dsh 会话（含终端），只在可信设备上使用。

在你接受「设备上其它 App 可拿到 root shell」之前，不要把这套装到有账号、
有密钥、有数据的设备上。

---

## 4. 云手机环境：厂商后台清理

云手机 / 租用设备是本方案最常见的落地环境，而它有几处不受你控制：

- **后台清理与冻结**：厂商的电源管理会杀后台进程、冻结后台 App。`deviceidle whitelist`
  与 `RUN_IN_BACKGROUND` 只能提高存活概率，**不能对抗厂商自己在应用层做的清理**。
  典型表现：放一会儿再回来，终端断开、`server/start.js` 已被杀。
  缓解：把厂商后台白名单/守护开关也打开（在厂商 App 里设），或让它常驻前台。
- **真实 root 语义不确定**：部分云手机的 root 是「受控 root」（su 存在但不完整），
  `pm install --user 0`、`setenforce 0`、`cmd deviceidle` 可能部分失败。
  `init-root.sh` 对这些命令都做了容错，因此**失败不会报错，只会静默少做一件事**——
  请按 [BUILD](BUILD.md) 的验证清单逐项确认，不要以为脚本 exit 0 就万事大吉。
- **重置与 OTA 会清掉 `/data/local/tmp/dsh-ago`**：厂商重置实例、换机、刷机后，
  工作目录、依赖、token 全部消失，需要重新走释放与初始化流程。没有持久化保证。
- **共享宿主与合规**：在租用的云手机上跑 root 与自动化，可能违反厂商服务条款；
  ADB/调试通道也可能被厂商策略限制或审计。**这部分风险由你自行判断与承担。**
- **无外网即不可用**：DSH 需要访问模型服务；若实例不出网，界面能开但对话不可用。

---

## 5. 构建与依赖的硬缺口

这些缺口会让「按文档做一遍」不等号于「一次成功」：

1. **`node-pty` 已不再是服务端的运行依赖**（2026-12-09 起 `server/start.js` 不再
   `require` 它，PTY 由 dsh 官方终端自己负责，加载失败不再影响服务端启动）。
   但 `server/package.json` 仍保留该依赖，因为 `scripts/update-node.sh` 的 `--rebuild`
   需要在 `server/` 内重编 node-pty 并预置 `server/prebuilt/pty-<abi>.node`
   （node 版本切换工具链的一部分）。所以「node-pty 没有 Android 预编译产物」仍是
   **工具链**的硬缺口（要 python3/make/g++ 或 NDK）。
2. **58 个外部依赖不在仓库里**（`zod`、`yaml`、`commander`、`koffi`、`undici`、
   `@xterm/headless` 等）。DSH 启动时会遍历整棵依赖树读取每个 `package.json`，
   **缺任何一层都会直接失败退出**。安装步骤见 [BUILD](BUILD.md) 步骤④。
3. **`vendor/` 里缺 6 个包**：`@deepseek-ai/dsh-cua-macos`、`@deepseek-ai/dsh-cua-windows`、
   `@deepseek-ai/libreoffice-kit`、`@deepseek-ai/node-addon-system-darwin-arm64`、
   `@deepseek-ai/node-addon-system-darwin-x64`、`@deepseek-ai/node-addon-system-linux-x64`。
   其中 5 个是可选依赖（平台不匹配，缺失正常），但
   **`@deepseek-ai/libreoffice-kit` 是 `dsh-office-kit` 的必需依赖**，
   一旦加载到 `dsh-office-kit` 就会解析失败。
4. **依赖不可提交、不可复现**：仓库 `.gitignore` 忽略 `node_modules/`，
   因此 `app/src/main/assets/runtime/node_modules/` 不会进版本库。
   每次干净检出后都必须重新执行依赖安装，否则打出来的 APK 在设备上起不来。
   这是有意为之（依赖不该进版本库），但它意味着**构建不可复现**：
   同一份提交在不同时间构建，依赖版本可能不同。
5. **本机网络可能不可用**：需要联网取 node tarball、npm 依赖、Chromium 产物。
   本工程不提供也无法提供这些产物的镜像或转存。
6. **未验证**：本仓库的编写环境是 Android arm64（**不是 x86_64 构建机**），
   上面这套流程（尤其是 `--cpu=arm64 --os=linux` 装出来的原生模块、
   在设备上编译 `node-pty`、整个 APK 的构建与安装）
   **没有经过端到端实测**；唯一实测过的是 `server/` 的离线冒烟（见 [VERIFY](VERIFY.md)）。
   请在第一次构建时按 [BUILD](BUILD.md) 的验证清单逐项确认，
   并把结果当作你自己的实测结论。

此外，仓库内部目前还有 **三处已核对到的不一致**（都会直接导致「装上了但跑不起来」，
它们分别属于 `app/` 与 `server/` 的范围，本文档只做记录，不改动那些目录）：

7. **`DSH_VENDOR` 缺一层**：`server/start.js` 用
   `path.join(DSH_VENDOR, 'lib', 'bin.js')` 找 dsh 入口，默认值却是
   `/data/local/tmp/dsh-ago/vendor/deepseek-ai`（少了 `/dsh`），拼出来是不存在的路径；
   而 `app/RootNodeLauncher.kt` 启动 node 时**没有设置**这个环境变量。
   后果：由 App 拉起时 dsh 子进程必然 spawn 失败（页面 502）。
   当前可行的绕过方式是让 `scripts/init-root.sh` 预启动（`PRESTART=1`，
   它显式传 `DSH_VENDOR=/data/local/tmp/dsh-ago/vendor/deepseek-ai/dsh`），
   App 随后因 `pgrep -f start.js` 命中而跳过自己那次启动。
   **真正的修法是改其中一侧**：给 `RootNodeLauncher` 加上该环境变量，
   或让 `start.js` 拼接 `dsh/lib/bin.js`。
8. **入口路径不一致**：`RootNodeLauncher.kt` 执行的是
   `cd /data/local/tmp/dsh-ago && nohup ./node start.js ...`（工作目录根下的 `start.js`），
   而仓库里服务端位于 `server/start.js`。打包时必须把 `server/start.js` 平铺成
   `assets/runtime/start.js`（`panel.js` 与 `static/` 同理，因为 `start.js` 用
   `__dirname` 定位它们），否则 App 启动时找不到入口。
   `scripts/init-root.sh` 与 [BUILD](BUILD.md) 已按 App 的实际命令对齐，
   但更干净的做法是让 App 改为 `./node server/start.js`。
9. **内嵌 Chromium 的包名是写死的**：`ChromiumProvisioner.PKG` 为
   `org.chromium.chrome.browser`，并用 `getLaunchIntentForPackage` 判断是否已安装。
   放进 assets 的 APK 若不是这个 applicationId，判断永远为 false：
   每次启动都会重复静默安装，且 `ActivityView` 找不到 Activity 而回落系统 WebView。

---

## 6. Chromium APK 的许可需自行核对

仓库里**没有也不需要** Chromium APK，但打包时你会把它塞进 APK 分发。请注意：

- Chromium 本体是 BSD 系自由许可，但**预编译的第三方产物经常额外捆绑**
  商标与品牌资源、专有编解码器、厂商二进制、专有字体等。这些部件的再分发条件
  与 Chromium 本体不同。
- **Google Chrome 是专有软件**，不要把它当作可自由再分发的对象；
  要内嵌请使用 Chromium（`chrome_public_apk`）或确认许可清晰的 FOSS 构建。
- 部分构建产物附带**品牌限制条款**（不得以「Chrome」名义分发、不得修改商标等）。
- 本仓库**不对任何 Chromium 产物的许可状态做任何声明或保证**，
  LICENSE/NOTICE 只覆盖 `vendor/deepseek-ai/` 下的 MIT 代码。
  你选择来源、打包、分发的许可责任**完全由你承担**。

若不想处理这些，走 [BUILD](BUILD.md) 步骤①的来源 C（降级系统 WebView），
代价是 UI 兼容性不保证。

---

## 7. 依赖预装与静默安装权限（A2）

本方案把两件在正常 App 里不可能做的事情当成了运行前提：

- **依赖预装**：node 二进制、370 个 DSH 包、58 个外部依赖、server 侧依赖
  都必须**在安装时就备好**（打进 assets）。运行期没有任何「下载并安装依赖」的能力，
  也没有网络兜底。缺一块，服务端就起不来。
- **静默安装权限**：内嵌 Chromium 由 `pm install -r --user 0` 静默安装，
  这需要 **root**（以及厂商 ROM 允许 `INSTALL_PACKAGES` 类操作）。
  普通 App 静默安装其它 APK 属于被明令禁止的行为；本工程是靠 root 绕开这一限制。
  后果：设备没 root 时，App 只能降级到系统 WebView；
  而 root 本身又引入了第 2 节的全部代价。
- **`--user 0` 的边界**：只对主用户生效。在**工作资料/多用户/访客**环境下，
  内嵌 Chromium 可能装到错误用户或根本装不上。
- **权限清单的现实**：`init-root.sh` 会尝试授予存储权限并加入电池白名单；
  在 Android 11+ 上「所有文件访问」实际由 `appops MANAGE_EXTERNAL_STORAGE` 控制，
  且这些操作**都需要 root 才能成功**。

---

## 8. 设备与架构限制

- **只支持 aarch64 Linux glibc**：assets 里的 node 是 aarch64 ELF，需要 glibc。
  因此 **x86_64 模拟器（多数云模拟器/开发机模拟器）直接不可用**，
  musl 版本 node 也不可用。`scripts/build-apk.sh` 会读 ELF 头 `e_machine` 检查
  （183=AArch64，62=x86_64），但这只是构建期检查。
- **Android 10（API 29）起**：`ActivityView` 是 API 29+ 的类；更低版本只能靠系统 WebView。
- **node 版本被写死**：DSH 的 `engines.node` 是 `^24.22.3 || >=26.13.1`，
  且 CLI 依赖 `import.meta.main`。低于此版本将静默不工作。
- **纯 arm64 单架构**：不打 x86/armeabi-v7a 的 node，设备仅 32 位时会失败。
- **建议 4 GB+ 内存**：node + 内嵌 Chromium + 370 个包同时驻留，
  低内存设备会被系统强杀（这也正是第 4 节清理问题的高发场景）。

---

## 9. 功能与运维限制

- **没有自动更新**：升级 DSH 版本要重新准备 `vendor/`、重装依赖、重打包、重装 App。
- **端口**：`7070`（DSH 内部）、`8080`（反代）当前是硬编码（可用 `--port` / `--proxy-port` 覆盖）。
  **8081（自研 PTY）已删除**：官方终端走 dsh 自身端口，经 8080 反代透传
  （含 WebSocket 升级转发）。`scripts/init-root.sh`、`container-run.sh` 等旧脚本仍会传
  `--term-port`，现在**被 `start.js` 静默忽略**（运行无害，脚本注释与文档口径待同步）。
- **没有 `/health` 端点**：DSH 自带的 Web 服务里没有该路由，反代也没有实现。
  [BUILD](BUILD.md) 的验证清单里对 `curl 8080/health` 的判读已按此说明。
- **浏览器侧限制**：内嵌 Chromium 的版本完全取决于你准备的 APK；
  与 Web UI 的最低要求不匹配时，页面可能白屏。系统 WebView 降级路径同理。
- **无沙箱的执行环境**：agent 在 root 下运行，可读写整机文件系统，
  对文件的操作**不可逆**（它可以删任何东西）。不要在装有重要数据的设备上试。
- **模型服务依赖**：需要有效的模型访问配置；本仓库不提供任何密钥、代理或绕过方案。
- **凭据与隐私**：会话内容、配置、可能的 API 凭据会落在
  `/data/local/tmp/dsh-ago/.dsh`（工作目录可被同机 App 读写，见第 2 节）。
  云端实例上的内容对厂商运维侧未必真正私有。

---

## 10. 未验证事项（明确标注，避免误以为已测）

以下是**本仓库当前状态下的未验证点**，不是"应该没问题"：

- **已验证的部分**：`server/` 反代链路离线冒烟 **11/11 通过**（假上游），并用
  **真实 vendor**（`vendor-current` = `0.2.3-alpha.4`）端到端跑通：8080 → 200、
  含 `__DSH_BOOT__`、页面无注入、`/__dsh/panel.js` → 404、8081 无监听（见 [VERIFY](VERIFY.md)）。
  这**不能**推断出其余部分可用。
- **仍未验证**：**官方终端在浏览器里是否真的可见、可交互**（本机无 GUI，只能证明官方页面
  返回 200 且页面插件清单里含 `dsh-client-ui-sidebar-terminal` 与
  `dsh-api-terminal-controller`，以及 8080 会转发 WebSocket 升级）；`app/` 工程编译
  （需要 x86_64 构建机 + Android SDK，本仓库环境是 Android arm64）；本套 `scripts/`
  没有在真机上执行过；APK 从未产出过，也从未安装过。
- `--cpu=arm64 --os=linux` 安装出的原生模块（`koffi` 等）是否真为可用 arm64 产物，未实测。
- 设备上编译 `node-pty` 是否可行：**在类 Unix 主机上**已确认用
  `npm_config_nodedir=<node 安装目录>` 可以编过（见 [VERIFY](VERIFY.md)），
  但**在 Android 设备上**用 NDK/设备工具链编译，未实测。
- 内嵌 Chromium 经 `ActivityView` + `pm install -r --user 0` 的实际行为（不同 ROM/云手机），未实测。
- `setenforce 0`、`cmd deviceidle whitelist`、`pm grant` 在各类云手机 root 环境下的成功率，未实测。
- 300-400 MB 的 APK 在具体云手机实例上的安装成功率与启动耗时，未实测。
- Web UI 在系统 WebView 降级路径下的显示与交互，未实测。

把清单当起点，不要当结论。第一次跑通前，假定每一步都可能失败。

---

## 11. 免责声明

- 本仓库是**非官方衍生**工程，与 DeepSeek 官方无关；`vendor/deepseek-ai/` 下的代码
  遵循 MIT，见根目录 `LICENSE` 与 `NOTICE`。
- 本仓库**不对可用性、安全性、合规性、数据完整性作任何担保**。
- root、SELinux 降级、静默安装、关闭沙箱都是**你自己在设备上做的选择**；
  由此产生的数据丢失、账号泄露、设备损坏、服务条款违反，责任由你承担。
- 如果上述任何一条你无法接受，**请不要安装**。

---

## 12. 2026-12-09 实测新增边界（必读）

这一节是今天在真机上跑通「内核更新 + App 内 runtime 更新 + 嵌入式浏览器」之后新增的代价与限制，
与前面各节冲突时以本节为准。

### 12.1 本云手机不接受合成输入（影响所有自动化验收）

实测（root 下）：

```text
tsu -c 'input tap 540 1478'      # 退出码 0
tsu -c 'input swipe 540 1200 540 400 200'   # 退出码 0
tsu -c 'input keyevent 3'        # 退出码 0
```

**界面没有任何变化**：对照实验在 Settings 里做 swipe，前后 `screencap` 的 md5 完全相同；
`mCurrentFocus` 也不变。结论：本机（云手机 wuying 实例）不接受 via-shell 的合成输入。

影响：
- 任何「需要点一下」的流程都不能由 agent 自动验证；本轮把 `UpdateActivity` 做成支持
  `--es action check|apply` 的 intent 入口，就是为了可自动化验收。
- 人工通过云手机管理端（客户端）操作仍然正常；这是环境限制，不是 App 的限制。
- 浏览器 First Run（FRE）无法自动点掉，只能预置 prefs（见 12.5）。

### 12.2 反代改为「服务端持有 dsh cookie」——本机鉴权边界进一步变弱

旧实现依赖浏览器存 cookie（补 token → 303 → 浏览器带 cookie）。Cromite 默认**不存 cookie**
（Cookie DB 为空），实测直接 `ERR_TOO_MANY_REDIRECTS`。现在反代自己完成握手、在服务端持有
`dsh-auth-*`，浏览器不需要也不该有 cookie（WS upgrade 同样处理）。

代价（比 `docs/KNOWN-LIMITS.md` 第 3 节原先描述的更弱）：
- 同机任意进程 `GET http://127.0.0.1:8080/` **直接拿到已认证的 DSH UI**，不需要 cookie、不需要 token；
  它随后可以正常调用 UI/API（含官方终端的 WebSocket，实测 `101 Switching Protocols`）。
- 也就是说，鉴权防线从「cookie 自动发放」退化为「**8080 就是已认证通道**」。
  在本工程已假设设备 root + 同机可信任的前提下这不是新增攻击面，但它确实更弱，
  缓解方案（App 私有 header/文件凭证、只接受内嵌 Chromium 的请求）**仍未实现**。

### 12.3 node 的部署形态：App uid 子进程 + 私有 runtime（不再复制 /data/local/tmp）

当前实际形态：

```text
node = /data/user/0/com.dshago/files/runtime/bin/node server/start.js --port 7070 --proxy-port 8080
uid  = App uid（不是 root）；父进程 = com.dshago（或启动后由 init 收养）
```

为什么改：首启/更新时把 1.1GB 的 `vendor-current` `cp -a` 到 `/data/local/tmp/dsh-ago`
**实测 64.8s**，而 `RootBootstrap.su` 硬超时 15s → 旧实现的应用内更新必然失败。
现在 node 直接从私有 runtime exec（`RootNodeLauncher.startFrom`），零大文件复制。

代价：
- node 与 App 同属一个 uid/进程组，App 进程组被系统杀掉时 node 一起死；
  「服务自愈」靠前台服务 `DshServerService` 的 5s 监控重新拉起（不是 root 守护进程）。
- 不再有 `/data/local/tmp/dsh-ago` 与 `/sdcard/dsh-ago` 的共享副本（`FirstRunInitializer` 的同步步骤已停用）；
  需要容器可读副本时走 `scripts/init-root.sh` 这类显式操作。

### 12.4 App 的 root 来自 Magisk 策略放行

本机根管理器是 Magisk（`/system/bin/su -> ./magisk`）。App（uid 10102）原先**没有**被放行，
所以它一直走无 root 路径（`su` 调用静默失败，见旧文档里「root 启动 node」与实际不符）。

本轮用 root 手工放行：

```bash
tsu -c 'magisk --sqlite "INSERT OR REPLACE INTO policies (uid,policy,until,logging,notification) \
  VALUES (10102,2,0,1,1)"'
```

放行后 `pm grant`、写其它 App 的 `shared_prefs`、静默安装浏览器才能工作；
普通手机上这等价于「用户第一次弹窗点允许」。

### 12.5 嵌入式浏览器（Cromite）能用了，但有三个前提

内核由 `scripts/update-kernel.sh` 单独安装（Cromite 153.0.8010.37），App 通过 `ActivityView`
把它嵌进自己的窗口（实测 `dumpsys display` 有 `mDisplayId=11` 的虚拟显示，截图见
`docs/KERNEL-UPDATE.md`）。前提：

1. **包名动态解析**：清单装的是 `org.cromite.cromite`，旧代码写死 `org.chromium.chrome.browser`
   → 永远走系统 WebView。已改成按已装包解析（prefs `kernel.browser.package` 可覆盖）。
2. **预置首次运行状态**：FRE 会停在「Welcome to Cromite」。在 `app_chrome` 与 `shared_prefs`
   全清的空状态下，先写下面两份 XML 再启动，可直接进 `chrome.Main`（实测）：
   `shared_prefs/org.cromite.cromite_preferences.xml` 与 `shared_prefs/ChromePrefs.xml`，
   各加 `<boolean name="first_run_flow" value="true" />`。
   App 侧 `ChromiumProvisioner.prepareSync` 会自动做（需 root；只做一次）。
3. **反代服务端 cookie**：否则 Cromite 不存 cookie → 303 死循环（见 12.2）。

不满足任一前提时 App 会退回系统 WebView（可用，但内核版本旧）。

App 内的内核更新入口（`KernelActivity`，2026-12-09 新增）另外还有三条代价：
- **必须有 root**（`pm install -r --user 0` 静默安装）；无 root 时页面明确报错，只能走命令行/手动装；
- **只有用户点击时才下载**（约 309MB），安装期需要约 2× 空间；装完要重新打开 App 才生效；
- 清单 URL 默认是 `REPLACE_ME` 占位，正式使用必须先配置自己的 raw 地址（页面里可编辑）。


### 12.6 打包与体积（zstd App 侧已落地）

- App 内已带自编 `lib/arm64-v8a/libzstddsh.so`（115,392 B，NEEDED 仅 libc/libm/libdl）。
- 资产两种形态：`runtime.tar.gz`（331MB）与 `runtime.tar.zst`（zstd -9，约 249MB）；
  `FirstRunInitializer` 优先 `.zst`，原生解码器不可用时回退 `.gz`。
- APK 实测：gzip **332,264,340 B** vs zstd **261,681,997 B**（**−70,582,343 B / −21.2%**）。
  首启解压实测数字见 `docs/STARTUP-LEVERS.md` 的 A/B 表。

### 12.7 工具链/网络的事实修正

- **curl 是 Android bionic 版**（`/system/bin/curl 7.64.1`），不是容器 curl：
  `curl -o /tmp/x` 实测 **rc=23（写失败）**；写 `/data/local/tmp` 正常。
  「`-o` 被容器钩子吞」的旧说法不准确——真正原因是 bionic curl 写容器路径失败。
  脚本里下载到容器路径一律用 shell 重定向 `>`。
- `raw.githubusercontent.com` 在本机不可达（curl 退出码 1）；GitHub release 直连超时。
  可靠镜像实测：`ghfast.top` ≈0.85–1.4 MB/s；`gh-proxy.com` ≈90 KB/s；`gh-proxy.net` 返回 195B 错误页。

### 12.8 官方设置页更新入口的信任边界（2026-12-10）

- 插件通过 `GET /__dshago/bridge.json`（8080 反代）拿到 `{port, token}`，再带 `X-DSHAGO-TOKEN` 调 App 内控制服务
  `127.0.0.1:<port>/{status,check,apply}`。**任何能访问 8080 的本机进程也能拿到这个 token**，从而触发
  「检查/更新运行环境与内核」并让 node 重启——与第 12.2 节「8080 就是已认证通道」是同一信任级，没有额外变弱，
  但也没有额外的 App 私有凭证保护。
- `--dshago` 控制服务只绑 127.0.0.1、token 每次 App 进程启动轮换、校验用常量时间比较；
  bridge 文件权限 600，但仍对同 uid 的组件可读。
- 插件是 runtime 的一部分：runtime 更新必须把 `plugin/dshago-updates/` 一起带上（pack/release-runtime 已处理）；
  如果用手写 tar 更新而漏掉插件，更新后设置页入口会消失（页面本身仍可用）。
