// manager.* — L1 元算子：把内核 managers（context/memory/storage/tool）暴露为可被
// operator-runtime 递归调度的算子。handler 返回 {op}（单子调用，交由 runtime 递归，落调用树）
// 或 {result}（终态）。
//
//   manager.context  → context.assemble (L0)
//   manager.memory   → memory.append / memory.read (L0)
//   manager.storage  → 直接调用 StorageManager（终态 result）
//   manager.tool     → 直接调用 ToolManager（终态 result）
export const ids = ['manager.context', 'manager.memory', 'manager.storage', 'manager.tool'];
export const level = 'L1';

export function create({ managers }) {
  return {
    'manager.context': async (input = {}) => {
      const action = input.action ?? 'assemble';
      if (action === 'assemble') {
        return { op: 'context.assemble', input: { sections: input.sections, memory: input.memory, maxTokens: input.maxTokens } };
      }
      if (action === 'attach') {
        managers.context.attach(input.item);
        return { op: 'context.assemble', input: { sections: input.sections, maxTokens: input.maxTokens } };
      }
      if (action === 'budget') return { result: managers.context.setBudget(input.maxTokens) };
      return { result: { code: 'UNKNOWN_ACTION', action } };
    },

    'manager.memory': async (input = {}) => {
      const action = input.action;
      if (action === 'append' || action === 'write') {
        return { op: 'memory.append', input: { sessionId: input.sessionId, content: input.content, role: input.role, scope: input.scope } };
      }
      if (action === 'read') {
        return { op: 'memory.read', input: { sessionId: input.sessionId, page: input.page, pageSize: input.pageSize, scope: input.scope } };
      }
      if (action === 'clear') return { result: managers.memory.clear(input.sessionId) };
      return { result: { code: 'UNKNOWN_ACTION', action } };
    },

    'manager.storage': async (input = {}) => {
      const action = input.action;
      if (action === 'read') return { result: managers.storage.read(input.path) };
      if (action === 'write') return { result: managers.storage.write(input.path, input.data) };
      if (action === 'list') return { result: managers.storage.list(input.dir) };
      return { result: { code: 'UNKNOWN_ACTION', action } };
    },

    'manager.tool': async (input = {}) => {
      const action = input.action ?? 'list';
      if (action === 'list') return { result: managers.tool.list() };
      if (action === 'resolve') return { result: managers.tool.resolve(input.opId) };
      if (action === 'allowed') return { result: managers.tool.allowed(input.opId) };
      return { result: { code: 'UNKNOWN_ACTION', action } };
    },
  };
}
