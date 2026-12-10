// context.assemble — L0 handler：拼接 system + messages（+ 可选 memory 段），
// 支持 section 开关（{system,messages,memory}），并执行 token 预算/裁剪。
// 状态与预算逻辑由内核 ContextManager 提供（闭包注入）。
export const id = 'context.assemble';
export const level = 'L0';

export function create({ managers }) {
  return {
    'context.assemble': async (input) => ({ result: managers.context.assemble(input) }),
  };
}
