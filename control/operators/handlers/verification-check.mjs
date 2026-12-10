// verification.check — L0 handler：对 content 做简单断言（criteria: minLength/maxLength/
// contains/notContains/regex），返回 ok + violations 列表。
export const id = 'verification.check';
export const level = 'L0';

export function create(/* deps */) {
  return { 'verification.check': async (input) => ({ result: check(input) }) };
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
  return { ok: violations.length === 0, violations, checks: Object.keys(criteria) };
}
