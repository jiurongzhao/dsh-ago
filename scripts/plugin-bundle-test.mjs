#!/usr/bin/env node
// Bundle 契约测试：验证 4 个离线库插件可作为 DSH bundle 被加载。
// 零依赖（仅 node: 内置模块）。运行：node scripts/plugin-bundle-test.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PLUGINS = [
  'dshago-tool-rag',
  'dshago-skills',
  'dshago-team',
  'dshago-context-curator',
];

let failures = 0;

for (const name of PLUGINS) {
  const dir = path.join(repo, 'plugin', name);
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const mod = await import(pathToFileURL(path.join(dir, 'index.js')).href);

  try {
    // 1) index.js 必须导出可调用的 apply（DSH 加载 bundle 时会调用它）
    assert.equal(typeof mod.apply, 'function', `${name}: 缺 export function apply()`);
    assert.doesNotThrow(() => mod.apply(), `${name}: apply() 抛错`);

    // 2) package.json 的 bundle 元数据
    assert.equal(pkg.type, 'module', `${name}: 缺 type: "module"`);
    assert.ok(pkg.exports && pkg.exports['.'], `${name}: 缺 exports["."]`);
    assert.ok(Array.isArray(pkg.files), `${name}: 缺 files 数组`);
    const patch = pkg?.dsh?.bundle?.patch;
    assert.equal(patch, './cordis.patch.yml', `${name}: dsh.bundle.patch 应为 ./cordis.patch.yml`);
    const patchPath = path.join(dir, patch.replace(/^\.\//, ''));
    assert.ok(existsSync(patchPath), `${name}: patch 文件 ${patch} 不存在`);

    // 3) cordis.patch.yml 里 id/name 与包名一致（id = 去 scope 的包名，参考官方 UI bundle）
    const patchText = readFileSync(patchPath, 'utf8');
    const fullName = pkg.name;
    const bare = fullName.replace(/^@[^/]+\//, '');
    assert.ok(
      patchText.includes(`name: '${fullName}'`) || patchText.includes(`name: "${fullName}"`),
      `${name}: cordis.patch.yml 缺 name: '${fullName}'`,
    );
    assert.ok(patchText.includes(`id: ${bare}`), `${name}: cordis.patch.yml 的 id 应为 ${bare}`);

    console.log(`PASS ${name}  (${fullName})`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL ${name}: ${err.message}`);
  }
}

console.log('');
if (failures > 0) {
  console.error(`${failures}/${PLUGINS.length} 个插件未通过 bundle 契约测试`);
  process.exit(1);
}
console.log(`全部 ${PLUGINS.length} 个离线库插件通过 bundle 契约测试`);
