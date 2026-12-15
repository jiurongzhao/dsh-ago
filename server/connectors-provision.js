'use strict';
/** connectors-provision.js — 云手机连接器运行时 provisioning（Android/bionic）。
 *
 *  两件事，均幂等、任一步失败只告警不阻断启动：
 *  1) syncConnectors：把 <runtime>/connectors（pack-runtime.sh 打入）同步到
 *     <filesDir>/connectors（RUNTIME_ROOT 的父目录下，路径跨 runtime 升级稳定），
 *     以 SHA256SUMS 是否一致判断是否需要复制；复制后强制关键文件可执行。
 *     取舍：复制而非直接指向 runtime 路径 —— runtime 目录随升级整体替换，
 *     files/connectors 是已实测验证过的稳定路径，代价是磁盘多占 ~89MB。
 *  2) seedConnectorPatch：仅当对应 bundle 已装进 profile（node_modules/@deepseek-ai/dsh-*）
 *     且 cordis.patch.yml 没有同 id 条目时，把 binDir/skillsDir 配置追加进
 *     <dshHome>/profiles/web/cordis.patch.yml；绝不覆盖/改写已有条目。
 */
const fs = require('fs');
const path = require('path');

const CONNECTORS = [
  {
    id: 'wecom', pkg: '@deepseek-ai/dsh-wecom',
    binDir: 'bin-wecom', skillsDir: 'skills/wecom',
  },
  {
    id: 'dingtalk', pkg: '@deepseek-ai/dsh-dingtalk',
    binDir: 'bin-dws', skillsDir: 'skills/dingtalk/multi',
  },
  {
    id: 'tencent-meeting', pkg: '@deepseek-ai/dsh-tencent-meeting',
    binDir: 'bin-tmeet', skillsDir: 'skills/tmeet-src',
  },
];

const EXECUTABLES = ['bin-wecom/wecom-cli', 'bin-tmeet/tmeet', 'bin-dws/dws', 'bin-dws/dws-real'];
// dws 首跑会在自己的 binDir（bin-dws/）自下载 glibc .so / skt.bin / runtime payload；
// 同步时把目标目录 bin-dws/ 下「源里没有」的文件带过去，避免升级 runtime 清掉运行缓存。
const PRESERVE_SUBTREE = 'bin-dws';

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function walk(dir, fn) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { fn(p, true); walk(p, fn); }
    else { fn(p, false); }
  }
}

function normalizeModes(root) {
  const execRel = new Set(EXECUTABLES);
  walk(root, (p, isDir) => {
    try {
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (isDir) { fs.chmodSync(p, 0o755); return; }
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) return;
      const keepExec = execRel.has(rel) || (st.mode & 0o111) !== 0 || p.startsWith(path.join(root, PRESERVE_SUBTREE) + path.sep);
      fs.chmodSync(p, keepExec ? 0o755 : 0o644);
    } catch { /* 单个文件权限失败不影响整体 */ }
  });
}

/** 把 dest/bin-dws 下源中不存在的缓存文件补进临时目录。 */
function preserveRuntimeCache(src, dest, tmp) {
  const srcSub = path.join(src, PRESERVE_SUBTREE);
  const destSub = path.join(dest, PRESERVE_SUBTREE);
  if (!fs.existsSync(destSub)) return;
  walk(destSub, (p, isDir) => {
    if (isDir) return;
    const rel = path.relative(dest, p);
    const target = path.join(tmp, rel);
    if (fs.existsSync(target) || fs.existsSync(path.join(src, rel))) return;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // 部分 Android 文件系统不支持 FICLONE，退回普通复制；复制后校验大小，避免静默丢缓存。
      try {
        fs.copyFileSync(p, target, fs.constants.COPYFILE_FICLONE);
      } catch {
        fs.copyFileSync(p, target);
      }
      if (fs.statSync(target).size !== fs.statSync(p).size) {
        fs.rmSync(target, { force: true });
      }
    } catch { /* 缓存丢了只是首跑重新下载 */ }
  });
}

/** 把 runtime 里的 connectors/ 同步到稳定目录；返回最终生效目录（无源则返回 null）。 */
function syncConnectors(runtimeRoot, log = console.warn) {
  const src = process.env.DSHAGO_CONNECTORS_SRC || path.join(runtimeRoot, 'connectors');
  const dest = process.env.DSHAGO_CONNECTORS_DIR || path.join(path.dirname(runtimeRoot), 'connectors');
  if (!fs.existsSync(path.join(src, 'SHA256SUMS'))) return null;
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const same = readText(path.join(dest, 'SHA256SUMS')) === readText(path.join(src, 'SHA256SUMS'));
  if (same && isDir(dest)) return dest;
  const tmp = `${dest}.tmp-${process.pid}`;
  const old = `${dest}.old-${process.pid}`;
  let movedOld = false;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, tmp, { recursive: true });
    preserveRuntimeCache(src, dest, tmp);
    normalizeModes(tmp);
    if (fs.existsSync(dest)) { try { fs.rmSync(old, { recursive: true, force: true }); } catch {} fs.renameSync(dest, old); movedOld = true; }
    fs.renameSync(tmp, dest);
    // 旧目录清理失败（如历史 root 属主残留导致 app uid 无法删）：保留旧目录并告警，不回滚新目录。
    if (movedOld) { try { fs.rmSync(old, { recursive: true, force: true }); } catch (e) { log(`[start] connectors 旧目录清理失败（可忽略，占用磁盘）：${old}（${e.code || e.message}）`); } }
    log(`[start] connectors 已同步 ${src} → ${dest}`);
  } catch (err) {
    // 目标目录已存在且可用时继续用旧的；都没有则插件会自己报 CLI 缺失。
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    if (movedOld && !fs.existsSync(dest)) { try { fs.renameSync(old, dest); } catch {} }
    log(`[start] connectors 同步失败（${err.message}），沿用 ${dest} 现状`);
  }
  return isDir(dest) ? dest : null;
}

/** 把三连接器的 binDir/skillsDir seed 进 profile cordis.patch.yml（幂等、不覆盖已有 id）。 */
function seedConnectorPatch(connectorsDir, dshHome, log = console.warn) {
  if (!connectorsDir || !dshHome) return;
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  let body = readText(patchFile);
  if (body === null) {
    body = '# Your patch layer for this dsh profile, applied after every bundle layer:\n' +
      '# a top-level YAML array of loader patch entries (id-targeted config\n' +
      '# overrides, disables, and insert lists; `!!js` expressions allowed).\n';
  }
  let appended = [];
  const needsNl = () => (body.length > 0 && !body.endsWith('\n') ? '\n' : '');
  for (const c of CONNECTORS) {
    // 只认顶层数组项（行首 `- id:`），避免误匹配 config 下嵌套的 id；允许行尾注释。
    if (new RegExp(`(?:^|\\n)-\\s+id:\\s*['"]?${c.id}['"]?\\s*(?:#.*)?(?:\\n|$)`).test(body)) continue;
    if (!fs.existsSync(path.join(profileDir, 'node_modules', ...c.pkg.split('/'), 'package.json'))) continue;
    body += needsNl() +
      `- id: ${c.id}\n  config:\n` +
      `    binDir: ${JSON.stringify(path.join(connectorsDir, c.binDir))}\n` +
      `    skillsDir: ${JSON.stringify(path.join(connectorsDir, c.skillsDir))}\n`;
    appended.push(c.id);
  }
  if (appended.length === 0) return;
  try {
    fs.writeFileSync(patchFile, body);
    log(`[start] connectors 配置已 seed 进 ${patchFile}：${appended.join(', ')}`);
  } catch (err) {
    log(`[start] connectors 配置 seed 失败（${err.message}），请在插件页手动配置 binDir/skillsDir`);
  }
}

/** start.js 入口：同步 + seed，整体 try 住不影响主启动流程。 */
function provisionConnectors(runtimeRoot, dshHome, log = console.warn) {
  try {
    seedConnectorPatch(syncConnectors(runtimeRoot, log), dshHome, log);
  } catch (err) {
    log(`[start] connectors provisioning 跳过：${err.message}`);
  }
}

module.exports = { provisionConnectors, syncConnectors, seedConnectorPatch, CONNECTORS };
