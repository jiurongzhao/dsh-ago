// sdk.test.mjs — plugin-sdk 单测（node:test + assert，零依赖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { validateManifest, validateFile } from '../validate.mjs';
import { createMockHost } from '../mock-host.mjs';
import { register } from '../examples/hello-plugin/index.js';

const VALID = {
  name: '@dshago/hello-plugin',
  version: '0.1.0',
  description: 'ok',
  dshago: { minVersion: '0.3.45' },
  capabilities: ['stats.read', 'mode.read'],
};

test('合法 manifest 通过', () => {
  const r = validateManifest(VALID);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('非法 manifest：name/version/capability 均报错', () => {
  const r = validateManifest({
    name: 'Bad_Name', // 作用域/大小写非法
    version: 'v1', // 非 semver
    capabilities: ['stats.read', 'nope.unknown'], // 未知能力
  });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length >= 3, `预期至少 3 条错误，实际 ${r.errors.length}`);
  assert.ok(r.errors.some((e) => e.includes('name')));
  assert.ok(r.errors.some((e) => e.includes('version')));
  assert.ok(r.errors.some((e) => e.includes('capabilities[1]')));
});

test('非法 manifest：缺失 capabilities / 重复 capability', () => {
  assert.equal(validateManifest({ name: '@dshago/x', version: '1.0.0' }).ok, false);
  assert.equal(validateManifest({ ...VALID, capabilities: ['exec', 'exec'] }).ok, false);
});

test('validateFile 读取示例 manifest 通过', () => {
  const r = validateFile(fileURLToPath(new URL('../examples/hello-plugin/manifest.json', import.meta.url)));
  assert.equal(r.ok, true);
});

test('mock host：已授权能力可用', () => {
  const { host } = createMockHost({ capabilities: ['mode.read', 'stats.read'] });
  assert.deepEqual(host.readMode(), { tier: 'thinking', recommendedEffort: 'high' });
  assert.deepEqual(host.readStats(), {});
});

test('mock host：未授权能力抛错', () => {
  const { host } = createMockHost({ capabilities: ['mode.read'] });
  assert.throws(() => host.readStats(), /stats\.read/);
  assert.throws(() => host.writeMode({ tier: 'pro' }), /mode\.write/);
  assert.throws(() => host.exec('ls'), /exec/);
});

test('mock host：记录 registerTool/hook/route 与 emit 事件', () => {
  const { host, calls, emittedEvents } = createMockHost({ capabilities: [] });
  host.registerTool({ name: 't', description: 'd' });
  host.hook('preTool', () => {});
  host.route('/x', () => {});
  host.emit('boot', { n: 1 });

  assert.deepEqual(calls.map((c) => c.kind), ['registerTool', 'hook', 'route']);
  assert.equal(calls[0].payload.name, 't');
  assert.deepEqual(emittedEvents, [{ event: 'boot', payload: { n: 1 } }]);
});

test('hello-plugin register：注册工具并读 mode/stats', () => {
  const { host, calls, emittedEvents } = createMockHost({ capabilities: ['stats.read', 'mode.read'] });
  const out = register(host);
  assert.equal(out.tool, 'hello');
  assert.equal(out.mode.tier, 'thinking');
  assert.deepEqual(out.stats, {});
  assert.equal(calls[0].kind, 'registerTool');
  assert.equal(calls[0].payload.name, 'hello');
  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0].event, 'hello.registered');
});
