// memory.append / memory.read — L0 handlers：读写 session 记忆。
// 短期（进程内环缓冲，shortCap 上限）+ 长期（.dsh/aios/memory/<session>.jsonl 持久化），
// 读支持分页（page / pageSize / hasMore）。状态由内核 MemoryManager 提供（闭包注入）。
export const id = ['memory.append', 'memory.read'];
export const level = 'L0';

export function create({ managers }) {
  return {
    'memory.append': async (input) => ({ result: managers.memory.append(input) }),
    'memory.read': async (input) => ({ result: managers.memory.read(input) }),
  };
}
