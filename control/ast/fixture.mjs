#!/usr/bin/env node
/**
 * control/ast/fixture.mjs — 白名单测试模块（task-70）
 *
 * 供 ast-loader.mjs 白名单命中、逐语句插桩后的语义/行/异常/fail-open 测试。
 * 同时直接 import runtime，导出 getCounters/configure/reset 供测试在子进程内
 * 读取 __opstmt 计数器（插桩注入的 import 与这里的 import 命中同一 runtime 实例）。
 */

import { getCounters, configure, reset } from './runtime.mjs';

export function add(a, b) {
  const s = a + b;
  return s;
}

export function boom() {
  const x = 1;
  const y = x * 2;
  throw new Error('boom-fixture');
}

export { getCounters, configure, reset };
