// mock-host.mjs — 最小 mock host：供插件 register(host) 单测使用。
// 记录 registerTool/hook/route 调用；未声明 capability 的访问会抛错；emit 事件进入 emittedEvents。

/**
 * @param {{capabilities?: string[]}} options 模拟已授予的能力集合。
 * @returns {{host: object, calls: object[], emittedEvents: object[]}}
 */
export function createMockHost({ capabilities = [] } = {}) {
  const granted = new Set(capabilities);
  const calls = [];
  const emittedEvents = [];

  function requireCapability(cap) {
    if (!granted.has(cap)) {
      throw new Error(`capability "${cap}" 未声明：请在 manifest 的 capabilities 中包含它`);
    }
  }
  function record(kind, payload) {
    calls.push({ kind, payload });
  }

  const state = {
    mode: { tier: 'thinking', recommendedEffort: 'high' },
    memory: {},
    stats: {},
    settings: {},
  };

  const host = {
    capabilities: [...granted],
    // 结构性注册（不消耗运行时能力；tool.register 是声明式标记）。
    registerTool(tool) {
      record('registerTool', tool);
      return tool && typeof tool.name === 'string' ? tool.name : null;
    },
    hook(name, fn) {
      record('hook', { name, fn: typeof fn === 'function' ? '[function]' : fn });
    },
    route(path, handler) {
      record('route', { path, handler: typeof handler === 'function' ? '[function]' : handler });
    },
    // 数据面访问：能力门控。
    readMode() {
      requireCapability('mode.read');
      return { ...state.mode };
    },
    writeMode(patch) {
      requireCapability('mode.write');
      state.mode = { ...state.mode, ...(patch ?? {}) };
      return { ...state.mode };
    },
    readMemory(key) {
      requireCapability('memory.read');
      return state.memory[key];
    },
    writeMemory(key, value) {
      requireCapability('memory.write');
      state.memory[key] = value;
    },
    readStats() {
      requireCapability('stats.read');
      return { ...state.stats };
    },
    getSettings() {
      requireCapability('ui.settings');
      return { ...state.settings };
    },
    setSettings(patch) {
      requireCapability('ui.settings');
      state.settings = { ...state.settings, ...(patch ?? {}) };
      return { ...state.settings };
    },
    exec(cmd) {
      requireCapability('exec');
      return `mock-exec:${cmd}`;
    },
    emit(event, payload) {
      emittedEvents.push({ event, payload });
    },
  };

  return { host, calls, emittedEvents };
}
