/*
 * control/seccomp-shim.mjs — deep 档的「早期 syscall denylist」（node --import 加载）
 *
 * 为什么是 --import：seccomp 过滤器是 **per-thread** 的，装上之前已存在的线程不受约束。
 * node 的 libuv threadpool（4 线程）在启动期很早就被创建，所以必须在**模块求值的最早期**
 * 装过滤器；`server/start.js` 把本文件作为 dsh 子进程 NODE_OPTIONS 里的第二个/第三个
 * `--import`（在 control/hook.mjs 之后、主入口之前），此时 threadpool 还没起来。
 *
 * 过滤器本身来自 native/seccomp-shim（N-API addon）：
 *   - Android/真机：bionic node → `native/seccomp-shim/build/android-arm64/seccomp_shim.node`
 *     （走 libc 的 `prctl` 路径，默认 syscallPath="prctl"）。
 *   - 容器/host 自测：glibc node → `native/seccomp-shim/build/seccomp_shim.node`。
 *     本机 Cortex 容器的 glibc 层被 libcortex-hook.so 注入、会伪造 prctl，那里
 *     **只有 `syscallPath:"raw"` 能真正装进内核**（见 native/seccomp-shim/README.md）。
 *   本文件按候选顺序尝试加载，并在装失败时自动用 raw 路径重试一次，两条形态都不用额外配置。
 *
 * 硬约束（静态 seccomp BPF 校验器只允许读 struct seccomp_data）：
 *   只能按 **syscall 号**（+ 参数标量）拒绝，**无法按路径字符串**过滤。
 *
 * 环境变量（全部可选，缺省即默认值；`--import` 场景下由 server/start.js 透传）：
 *   DSHAGO_SECCOMP=off|0|no|skip          关闭整个 shim（不加载 addon）
 *   DSHAGO_SECCOMP=<默认|名字列表>         逗号/空白/冒号分隔的 syscall 名；缺省用 DEFAULT_DENY
 *                                         （未知名字默认丢弃并告警；DSHAGO_SECCOMP_STRICT=1 改为失败）
 *   DSHAGO_SECCOMP_ADDON=<绝对路径>         显式指定 .node（最高优先级）
 *   DSHAGO_SECCOMP_PATH=prctl|raw          强制 prctl 路径选择（缺省 prctl，失败自动 raw 重试）
 *   DSHAGO_SECCOMP_ERRNO=<名字|数字>         命中时返回的 errno（缺省 EACCES）
 *   DSHAGO_SECCOMP_KILL=1                   命中时 SECCOMP_RET_KILL_PROCESS（SIGSYS 杀进程）
 *   DSHAGO_SECCOMP_QUIET=1                  不打 [seccomp] 日志（默认打）
 *
 * 失败一律 fail-open：找不到 addon / 加载失败 / 安装失败都只写一行 `[seccomp] …` 日志，
 * 绝不抛异常、绝不阻塞 dsh 启动（deep 档的其它层照常生效）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** addon 候选根目录：runtime 根（control/ 的父目录）→ DSH_ROOT → 仓库根。 */
function addonRoots() {
  const roots = [];
  const push = (value) => {
    if (typeof value !== 'string' || value === '') return;
    const resolved = path.resolve(value);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  push(path.resolve(HERE, '..'));       // <runtime>/control → <runtime>
  push(process.env.DSH_ROOT);
  push(path.resolve(HERE, '..', '..')); // 仓库根（control/ 的上一级）
  return roots;
}

/** addon 候选文件：android-arm64 优先（真机），host 构建兜底（容器自测）。 */
function addonCandidates() {
  const explicit = process.env.DSHAGO_SECCOMP_ADDON;
  if (explicit && explicit !== '') return [path.resolve(explicit)];
  const names = [
    ['native', 'seccomp-shim', 'build', 'android-arm64', 'seccomp_shim.node'],
    ['native', 'seccomp-shim', 'build', 'seccomp_shim.node'],
  ];
  const out = [];
  for (const root of addonRoots()) {
    for (const parts of names) out.push(path.join(root, ...parts));
  }
  return out;
}

/**
 * 默认 denylist：容器逃逸 / 内核注入 / 调试附加 / 换根 / 内存取证类 syscall。
 * 故意**不含** execve/fork/clone 等 dsh 自身启动与工具调用必需的 syscall
 * （deny execve 会让子进程/工具直接不可用，属另一档策略，按需用 DSHAGO_SECCOMP 覆盖）。
 */
const DEFAULT_DENY = [
  'mount', 'umount2', 'ptrace', 'kexec_load', 'kexec_file_load',
  'init_module', 'finit_module', 'delete_module', 'pivot_root', 'chroot',
  'swapon', 'swapoff', 'reboot', 'setns', 'unshare', 'open_by_handle_at',
  'bpf', 'perf_event_open', 'userfaultfd', 'add_key', 'keyctl', 'request_key',
];

const DEFAULT_ERRNO = 'EACCES';

/** 关掉开关的字面量。 */
function isOff(value) {
  return /^(off|0|no|skip|disable|disabled)$/i.test(String(value ?? '').trim());
}

/** 解析 denylist：缺省/`default`/`1` → DEFAULT_DENY；否则按分隔符切名字。 */
function denyList() {
  const raw = String(process.env.DSHAGO_SECCOMP ?? '').trim();
  if (raw === '' || raw === '1' || /^(default|on|yes)$/i.test(raw)) return [...DEFAULT_DENY];
  return raw.split(/[,:\s]+/).map((name) => name.trim()).filter(Boolean);
}

/** /proc/self/status 的 Seccomp 三行（装完后的内核侧真值，与 addon 自报互为印证）。 */
function kernelStatus() {
  try {
    const lines = fs.readFileSync('/proc/self/status', 'utf8').split('\n');
    return lines.filter((line) => /^(Seccomp|Seccomp_filters|NoNewPrivs):/.test(line))
      .map((line) => line.trim()).join(' | ');
  } catch {
    return '(unreadable /proc/self/status)';
  }
}

/**
 * 按环境变量安装过滤器。返回值恒为对象（不抛）：
 *   { ok, skipped, reason, addon, syscallPath, ruleCount, rules[], errnoName, kernelStatus }
 * 供 server/start.js 之外的测试/探针直接 import 调用（不必走 NODE_OPTIONS）。
 */
export function installFromEnv(options = {}) {
  const quiet = options.quiet ?? (process.env.DSHAGO_SECCOMP_QUIET === '1');
  const log = options.log ?? ((message) => { if (!quiet) process.stderr.write(`[seccomp] ${message}\n`); });
  const result = {
    ok: false, skipped: false, reason: null, addon: null,
    syscallPath: null, ruleCount: 0, rules: [], errnoName: null,
    killOnViolation: false, kernelStatus: kernelStatus(), pid: process.pid,
  };
  const fail = (message) => { result.reason = message; log(`skip: ${message}`); return result; };

  if (isOff(process.env.DSHAGO_SECCOMP)) {
    result.skipped = true;
    return fail('DSHAGO_SECCOMP=off');
  }

  const candidates = addonCandidates();
  const found = candidates.find((file) => fs.existsSync(file)) ?? null;
  if (found === null) {
    result.skipped = true;
    return fail(`addon 不存在（候选：${candidates.join(' / ')}）`);
  }

  let addon = null;
  const loadErrors = [];
  for (const file of [found, ...candidates.filter((candidate) => candidate !== found)]) {
    if (!fs.existsSync(file)) continue;
    try {
      addon = require(file);
      result.addon = file;
      break;
    } catch (error) {
      loadErrors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (addon === null) {
    result.skipped = true;
    return fail(`addon 加载失败（${loadErrors.join(' / ')}）`);
  }

  const wanted = denyList();
  const unknown = [];
  const known = [];
  for (const name of wanted) {
    const nr = typeof addon.syscallNumberFor === 'function' ? addon.syscallNumberFor(name) : undefined;
    if (typeof nr === 'number' && Number.isFinite(nr)) known.push(name);
    else unknown.push(name);
  }
  if (unknown.length > 0 && process.env.DSHAGO_SECCOMP_STRICT === '1') {
    result.skipped = true;
    return fail(`未知 syscall 名（strict）：${unknown.join(' ')}`);
  }
  if (unknown.length > 0) log(`warn: 本架构无这些 syscall，已丢弃：${unknown.join(' ')}`);
  if (known.length === 0) {
    result.skipped = true;
    return fail('denylist 为空（没有可用的 syscall 名）');
  }

  const killOnViolation = process.env.DSHAGO_SECCOMP_KILL === '1';
  const errnoName = String(process.env.DSHAGO_SECCOMP_ERRNO ?? '').trim() || DEFAULT_ERRNO;
  const configuredPath = String(process.env.DSHAGO_SECCOMP_PATH ?? '').trim().toLowerCase();
  if (configuredPath !== '' && !/^(prctl|raw)$/.test(configuredPath)) {
    log(`warn: DSHAGO_SECCOMP_PATH=${configuredPath} 非法（prctl | raw），按 prctl 处理`);
  }
  // 默认 prctl 失败（容器里 libcortex-hook 伪造 prctl）时自动用 raw 重试一次：
  // 真机 bionic 走 prctl 一次成功，容器自测不用额外配 DSHAGO_SECCOMP_PATH。
  const attempts = configuredPath === 'raw' ? ['raw'] : ['prctl', 'raw'];

  const errors = [];
  for (const syscallPath of attempts) {
    try {
      const install = addon.installSeccomp({
        denySyscalls: known,
        syscallPath,
        killOnViolation,
        errnoName,
        onUnknownSyscall: 'ignore',
      });
      result.ok = true;
      result.syscallPath = install && install.syscallPath ? install.syscallPath : syscallPath;
      result.ruleCount = install && install.ruleCount ? install.ruleCount : known.length;
      result.rules = known;
      result.errnoName = install && install.errnoName ? install.errnoName : errnoName;
      result.killOnViolation = Boolean(install && install.killOnViolation);
      result.seccompModeAfter = install ? install.seccompModeAfter : undefined;
      result.kernelStatus = kernelStatus();
      log(`installed=1 pid=${result.pid} addon=${result.addon} path=${result.syscallPath}`
        + ` rules=${result.ruleCount} action=${result.killOnViolation ? 'KILL_PROCESS' : `ERRNO:${result.errnoName}`}`
        + ` kernel[${result.kernelStatus}]`);
      if (attempts.indexOf(syscallPath) > 0) log(`note: ${attempts[0]} 路径失败、raw 重试成功（容器伪造 prctl 的已知现象）`);
      return result;
    } catch (error) {
      errors.push(`${syscallPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  result.skipped = true;
  return fail(`安装失败（${errors.join(' / ')}）`);
}

/** `--import` 场景：模块求值即安装（早期，threadpool 之前）。 */
installFromEnv();
