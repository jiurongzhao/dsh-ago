// control/pm-shim.mjs
//
// PM 垫片（与 scripts/deep-node-pm.sh 里生成的那份**逐字相同**，避免两处漂移）：
//   tier=pro / deep-research 时由 server/start.js 通过 NODE_OPTIONS=--import 预加载。
// ① PM 硬禁用 fsync 且没有 flag 能放行；② PM 下 @deepseek-ai/* 的祖先 existsSync 探测
// 会抛 ERR_ACCESS_DENIED → 启动 fatal。两块垫片都只在被 import 时生效，非 PM 进程加载无副作用。
// deep-node-pm.sh 生成：PM 启用后 fsync 被硬禁用，且没有 --allow-* 能放行；
// DSH 的 dsh-storage-json.writeAtomic / fsyncDirectory 依赖 FileHandle.sync()，
// 这里把它降级成 no-op，使 workspace 等 required 插件能激活。
// 代价：writeAtomic 不再有 fsync 持久化保证（进程崩溃/断电可能丢最后一次写）。
//
// Node 26 不再导出 fs.promises.FileHandle（prototype 直接改不到），而且 ESM 的
// `import { open } from 'node:fs/promises'` 在其它模块里不会看到我们对 fsp.open 的改写；
// 所以用「自己 open 一个（只读、已在白名单内的）文件拿实例 → 改它原型上的 sync/datasync」
// 这条唯一有效的路子。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const FSYNC_SHIM = process.env.PM_FSYNC_SHIM !== '0';
const noopAsync = async () => {};
const noopSync = () => {};
const noopCb = (fd, cb) => {
  const done = typeof fd === 'function' ? fd : cb;
  if (typeof done === 'function') done(null);
};

function patchProto(proto, how) {
  if (!proto) return false;
  proto.sync = noopAsync;
  proto.datasync = noopAsync;
  process.stderr.write(`[pm-shim] FileHandle.prototype 已降级（${how}）\n`);
  return true;
}

if (FSYNC_SHIM) {
  let patched = false;
  try {
    if (fsp.FileHandle && fsp.FileHandle.prototype) {
      patched = patchProto(fsp.FileHandle.prototype, 'fs.promises.FileHandle');
    }
    if (!patched) {
      const selfPath = fileURLToPath(import.meta.url);
      const handle = await fsp.open(selfPath, 'r');
      patched = patchProto(Object.getPrototypeOf(handle), 'open() 实例原型');
      await handle.close();
    }
  } catch (error) {
    process.stderr.write(`[pm-shim] 原型降级失败：${error && error.message}\n`);
  }
  fs.fsync = noopCb;
  fs.fdatasync = noopCb;
  fs.fsyncSync = noopSync;
  fs.fdatasyncSync = noopSync;
}

// ---- 探测降级（--probe-shim）------------------------------------------------
// DSH 用 existsSync 一路探测祖先目录（selfReferenceName 走到 `/package.json`）。
// PM 下越界探测直接抛 ERR_ACCESS_DENIED → 启动 fatal。这里在内存里把 DSH 模块源码里的
// 裸 `existsSync(` 调用换成 __pmExists：被拒时按「不存在」返回，并打印被拒路径。
const PROBE_SHIM = process.env.PM_PROBE_SHIM !== '0';
if (PROBE_SHIM) {
  const { registerHooks } = await import('node:module');
  const REPORTED = new Set();
  const denied = (p, error) => {
    if (!REPORTED.has(p)) {
      REPORTED.add(p);
      process.stderr.write(`[pm-shim] existsSync 越界 -> 视为不存在: ${p} (${error && error.code})\n`);
    }
  };
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (typeof url !== 'string' || !url.includes('/@deepseek-ai/')) return result;
      let source = result && result.source != null ? String(result.source) : '';
      if (!source.includes('existsSync(')) return result;
      source = source.replace(/(?<![.\w])existsSync\(/g, '__pmExists(');
      source += `
function __pmExists(p) { try { return existsSync(p); } catch (error) { globalThis.__pmExistsDenied && globalThis.__pmExistsDenied(p, error); return false; } }
`;
      return { ...result, source };
    },
  });
  globalThis.__pmExistsDenied = denied;
  process.stderr.write('[pm-shim] 探测降级垫片已装（@deepseek-ai/* 的 existsSync 越界 = 不存在）\n');
}
