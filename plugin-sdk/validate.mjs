// validate.mjs — 零依赖 manifest 校验器（不引 ajv，直接镜像 manifest.schema.json）。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CAPABILITIES = new Set([
  'mode.read', 'mode.write', 'tool.register', 'ui.settings',
  'memory.read', 'memory.write', 'stats.read', 'exec',
]);
const NAME_RE = /^@dshago\/[a-z0-9-]+$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CONTRIBUTE_KEYS = new Set(['tools', 'ui', 'routes']);

/**
 * 校验一个已解析的 manifest 对象。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateManifest(obj) {
  const errors = [];
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, errors: ['manifest 必须是 JSON 对象'] };
  }

  if (typeof obj.name !== 'string' || !NAME_RE.test(obj.name)) {
    errors.push(`name 必须匹配 ${NAME_RE.source}（如 @dshago/hello-plugin）`);
  }
  if (typeof obj.version !== 'string' || !SEMVER_RE.test(obj.version)) {
    errors.push('version 必须是合法 semver（如 0.1.0）');
  }
  if (obj.description !== undefined && typeof obj.description !== 'string') {
    errors.push('description 必须是字符串');
  }

  if (obj.dshago !== undefined) {
    if (typeof obj.dshago !== 'object' || obj.dshago === null || Array.isArray(obj.dshago)) {
      errors.push('dshago 必须是对象');
    } else if (
      obj.dshago.minVersion !== undefined
      && (typeof obj.dshago.minVersion !== 'string' || !SEMVER_RE.test(obj.dshago.minVersion))
    ) {
      errors.push('dshago.minVersion 必须是合法 semver');
    }
  }

  if (!Array.isArray(obj.capabilities)) {
    errors.push('capabilities 必须是数组');
  } else {
    const seen = new Set();
    obj.capabilities.forEach((cap, i) => {
      if (typeof cap !== 'string' || !CAPABILITIES.has(cap)) {
        errors.push(`capabilities[${i}] 非法：${String(cap)}（允许 ${[...CAPABILITIES].join(', ')}）`);
      } else if (seen.has(cap)) {
        errors.push(`capabilities[${i}] 重复：${cap}`);
      }
      seen.add(cap);
    });
  }

  if (obj.contributes !== undefined) {
    if (typeof obj.contributes !== 'object' || obj.contributes === null || Array.isArray(obj.contributes)) {
      errors.push('contributes 必须是对象');
    } else {
      for (const key of Object.keys(obj.contributes)) {
        if (!CONTRIBUTE_KEYS.has(key)) errors.push(`contributes.${key} 不是允许的贡献点（tools/ui/routes）`);
      }
    }
  }

  if (
    obj.permissions !== undefined
    && (typeof obj.permissions !== 'object' || obj.permissions === null || Array.isArray(obj.permissions))
  ) {
    errors.push('permissions 必须是对象');
  }

  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

/**
 * 读取并校验一个 manifest.json 文件。
 * @param {string} filePath 文件路径。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateFile(filePath) {
  let text;
  try {
    text = readFileSync(resolve(filePath), 'utf8');
  } catch (error) {
    return { ok: false, errors: [`无法读取 ${filePath}: ${error.message}`] };
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`JSON 解析失败: ${error.message}`] };
  }
  return validateManifest(obj);
}
