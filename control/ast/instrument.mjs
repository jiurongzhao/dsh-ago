#!/usr/bin/env node
/**
 * control/ast/instrument.mjs — AST 逐语句插桩（task-70）
 *
 * 纯函数源码变换：用 acorn 解析 ESM，在每条「可插桩」语句前后插入
 * `__opstmt(before/after)` 调用；函数体包裹 try/catch，异常时回传
 * `__opstmt(error)`。设计约束（不改 vendor，仅白名单，fail-open）：
 *
 *   - 只对「会正常跑完」的叶子语句做 before+after 计时：
 *     ExpressionStatement / VariableDeclaration / FunctionDeclaration /
 *     ClassDeclaration / DebuggerStatement / 各类 export 声明；
 *   - return/throw/break/continue 不插 after（否则 after 永不执行、调用栈失衡），
 *     它们的异常由函数级 try/catch 统一记录；
 *   - import/export-all 顶层声明不插桩（必须保持在模块顶层）；
 *   - 容器语句（if/for/while/switch/try/block/…）不作为单元插桩，仅递归其子语句；
 *     单语句体（无花括号的 if/for/else 等）先包一层 `{ }` 再插桩，避免把
 *     `if (c) s` 拆成两条语句（语义破坏）；
 *   - 函数体（含表达式中的 function/arrow/method）由 acorn-walk.full 全量发现，
 *     统一 try/catch 包裹 + 内部语句插桩，避免对表达式内联函数漏插。
 *
 * 变换只做「语句级兄弟插入 + 单语句体包花括号」，不重写任何表达式，不改变
 * 作用域/控制流，因此对白名单模块语义等价（详见 ast-report.md §1）。
 */

import { parse } from 'acorn';
import * as walk from 'acorn-walk';

export const RUNTIME_IMPORT_NAME = '__opstmt';
export const ERR_VAR = '__dshago_e';

// 可插桩（before+after 计时）叶子语句类型
const TIMED_LEAF = new Set([
  'ExpressionStatement',
  'VariableDeclaration',
  'FunctionDeclaration',
  'ClassDeclaration',
  'DebuggerStatement',
]);

// 编辑顺序（pos 升序 + order 升序应用；同 pos 时 order 决定先后）
const ORDER = {
  FN_OPEN: 0, // 函数体 try {
  BLOCK_OPEN: 1, // 单语句体 {
  BEFORE: 2, // before 钩子
  AFTER: 3, // after 钩子
  BLOCK_CLOSE: 4, // 单语句体 }
  FN_CLOSE: 5, // 函数体 } catch(...){...}
};

/**
 * instrumentSource(source, meta) → { code, report }
 * meta: { file, parentId?, runtimeUrl? }
 *   file       — path 前缀，生成 "file:line:col"
 *   parentId   — statement grain 的 parentId（atom/op id）
 *   runtimeUrl — 注入 import 的运行时 URL（file:// 字符串）；缺省则不注入 import
 * 解析失败会抛出（由调用方 fail-open）。
 */
export function instrumentSource(source, meta = {}) {
  const file = meta.file ?? '<anon>';
  const parentId = meta.parentId ?? null;
  const runtimeUrl = meta.runtimeUrl ?? null;

  const ast = parse(String(source), {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    ranges: true,
    allowHashBang: true,
    allowAwaitOutsideFunction: true,
  });

  const edits = []; // {pos, order, text}
  const functionBodies = new Set(); // BlockStatement（函数体）需 try/catch 包裹
  const report = { statements: 0, functionBodies: 0, ids: [] };
  let seq = 0;

  // 1) 全量发现函数体（含表达式中的 function/arrow/method；用 node.type 判断，
  //    因为 walk.full 回调的第三个参数是 walker 类型名，FunctionDeclaration 记为 "Function"）。
  walk.full(ast, (node) => {
    const t = node.type;
    if (t === 'FunctionDeclaration' || t === 'FunctionExpression') {
      if (node.body && node.body.type === 'BlockStatement') functionBodies.add(node.body);
    } else if (t === 'ArrowFunctionExpression') {
      if (node.body && node.body.type === 'BlockStatement') functionBodies.add(node.body);
    }
  });

  // 2) 函数体 try/catch 包裹（在 body 的 `{` 之后、`}` 之前插入）
  for (const body of functionBodies) {
    edits.push({ pos: body.start + 1, order: ORDER.FN_OPEN, text: 'try {' });
    edits.push({
      pos: body.end - 1,
      order: ORDER.FN_CLOSE,
      text: `} catch (${ERR_VAR}) { __opstmt(2, ${ERR_VAR}); throw ${ERR_VAR}; }`,
    });
    report.functionBodies += 1;
  }

  // 3) 语句遍历 + 插桩
  const idOf = (node) => {
    const id = `s${seq++}`;
    const loc = node.loc.start;
    const path = `${file}:${loc.line}:${loc.column + 1}`;
    return { id, path };
  };

  function instrumentLeaf(stmt) {
    const { id, path } = idOf(stmt);
    const parentArg = parentId == null ? 'null' : JSON.stringify(parentId);
    edits.push({
      pos: stmt.start,
      order: ORDER.BEFORE,
      text: `__opstmt(0, ${JSON.stringify(id)}, ${JSON.stringify(path)}, ${parentArg});\n`,
    });
    edits.push({
      pos: stmt.end,
      order: ORDER.AFTER,
      text: `;\n__opstmt(1, ${JSON.stringify(id)}, ${JSON.stringify(path)});`,
    });
    report.statements += 1;
    report.ids.push({ id, path });
  }

  // 单语句体位置：非块则包一层花括号再插桩（保证 if(c)s / for(..)s 不被拆散）
  function visitChildPosition(child) {
    if (child == null) return;
    if (child.type === 'BlockStatement') {
      visitStatement(child);
      return;
    }
    edits.push({ pos: child.start, order: ORDER.BLOCK_OPEN, text: '{' });
    edits.push({ pos: child.end, order: ORDER.BLOCK_CLOSE, text: '}' });
    visitStatement(child);
  }

  function visitStatement(stmt) {
    if (stmt == null) return;
    switch (stmt.type) {
      case 'BlockStatement':
      case 'StaticBlock':
        for (const s of stmt.body) visitStatement(s);
        return;
      case 'IfStatement':
        visitChildPosition(stmt.consequent);
        if (stmt.alternate) visitChildPosition(stmt.alternate);
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'LabeledStatement':
      case 'WithStatement':
        visitChildPosition(stmt.body);
        return;
      case 'SwitchStatement':
        for (const c of stmt.cases) for (const s of c.consequent) visitStatement(s);
        return;
      case 'TryStatement':
        for (const s of stmt.block.body) visitStatement(s);
        if (stmt.handler) for (const s of stmt.handler.body.body) visitStatement(s);
        if (stmt.finalizer) for (const s of stmt.finalizer.body) visitStatement(s);
        return;
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        // 声明/export 整体作为叶子计时；不进入其函数体——函数体统一由
        // functionBodies 集合逐条插桩，避免重复。
        instrumentLeaf(stmt);
        return;
      default:
        if (TIMED_LEAF.has(stmt.type)) instrumentLeaf(stmt);
        // return/throw/break/continue/import/export-all/empty 跳过
        return;
    }
  }

  // 3b) 顶层语句 + 每个函数体的内部语句
  for (const s of ast.body) visitStatement(s);
  for (const body of functionBodies) {
    for (const s of body.body) visitStatement(s);
  }

  // 4) 应用编辑（pos 升序、order 升序；同 pos 时 order 决定先后）
  edits.sort((a, b) => (a.pos - b.pos) || (a.order - b.order));
  let out = '';
  let cursor = 0;
  for (const e of edits) {
    out += source.slice(cursor, e.pos);
    out += e.text;
    cursor = e.pos;
  }
  out += source.slice(cursor);

  // 5) 前置 import（注入 __opstmt 绑定）。shebang 必须保持在首行，故 import 置于其后。
  const HB_RE = /^#![^\n]*\n?/;
  const hb = source.match(HB_RE);
  const hashbang = hb ? hb[0] : '';
  const preamble = runtimeUrl
    ? `import { ${RUNTIME_IMPORT_NAME} } from ${JSON.stringify(runtimeUrl)};\n`
    : '';
  const code = hashbang
    ? hashbang + preamble + out.slice(hashbang.length)
    : preamble + out;

  return { code, report };
}

export default instrumentSource;
