// verification.check — L0 handler：对 content 做结构化断言（minLength/maxLength/
// contains/notContains/regex），返回统一 OperatorResult。
//
// 向后兼容：result 顶层额外暴露 ok / violations / checks 三个字段（aios-kernel.test
// 仍按旧形状读取）；OperatorResult 的核心内容同时放在 artifacts 里。
import { ok as okResult, fail as failResult, emitFeedback } from './_opresult.mjs';

export const id = 'verification.check';
export const level = 'L0';

export function create(deps = {}) {
  return {
    'verification.check': async (input, ctx) => {
      const result = check(input);
      emitFeedback(deps.feedback, 'verification.check', result, ctx);
      return { result };
    },
  };
}

function check(input = {}) {
  const content = input?.content ?? '';
  const criteria = input?.criteria ?? {};
  const s = String(content);
  const violations = [];
  if (criteria.minLength != null && s.length < criteria.minLength) {
    violations.push(`minLength: ${s.length} < ${criteria.minLength}`);
  }
  if (criteria.maxLength != null && s.length > criteria.maxLength) {
    violations.push(`maxLength: ${s.length} > ${criteria.maxLength}`);
  }
  if (criteria.contains != null && !s.includes(criteria.contains)) {
    violations.push(`missing substring: ${criteria.contains}`);
  }
  if (criteria.notContains != null && s.includes(criteria.notContains)) {
    violations.push(`forbidden substring: ${criteria.notContains}`);
  }
  if (criteria.regex != null && !new RegExp(criteria.regex).test(s)) {
    violations.push(`regex failed: ${criteria.regex}`);
  }
  const checks = Object.keys(criteria);
  const artifacts = { ok: violations.length === 0, violations, checks };
  const base = violations.length === 0
    ? okResult(artifacts, { score: 1, confidence: 1 })
    : failResult(violations[0], {
        score: Math.max(0, 1 - violations.length * 0.2),
        confidence: 1,
        artifacts,
      });
  // 向后兼容旧字段（aios-kernel.test.mjs 读取 result.ok / result.violations）
  return { ...base, ok: artifacts.ok, violations, checks };
}
