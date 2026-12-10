// tool.bash — L0 handler：复用 operator-runtime 的内置 tool.bash（sh / sandbox-exec）。
// 不做重复实现：直接把 runtime 的 BUILTINS['tool.bash'] 接线到本算子 id 上。
import { BUILTINS } from '../../operator-runtime.mjs';

export const id = 'tool.bash';
export const level = 'L0';

export function create(/* deps */) {
  return { 'tool.bash': BUILTINS['tool.bash'] };
}
