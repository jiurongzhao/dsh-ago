// hello-plugin — 示例插件入口。host 由平台注入，register 是唯一约定入口。
// 本插件声明 capabilities:["stats.read","mode.read"]，因此可读 mode 与 stats，
// 但不能 writeMode / writeMemory / exec（mock host 会抛错）。

export function register(host) {
  host.registerTool({
    name: 'hello',
    description: '返回问候与当前推理档位',
    parameters: { name: 'string' },
  });

  const mode = host.readMode(); // 需要 mode.read
  const stats = host.readStats(); // 需要 stats.read

  host.emit('hello.registered', { tool: 'hello', mode: mode.tier });

  return { tool: 'hello', mode, stats };
}
