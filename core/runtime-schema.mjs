// Minimal, fail-closed JSON Schema validation for the MCP tool surface.
// Supports only the vocabulary used by mcp-core.mjs; no dependency or remote resolution.
const TYPES = new Set(['null', 'array', 'object', 'integer', 'number', 'string', 'boolean']);
const KEYWORDS = new Set([
  'type', 'const', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern',
  'items', 'minItems', 'maxItems', 'uniqueItems', 'properties', 'required',
  'additionalProperties', 'description',
]);

function typeOk(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  return false;
}

function schemaError(message, path) {
  return { ok: false, code: 'BAD_SCHEMA', message, path };
}

function inputError(message, path) {
  return { ok: false, code: 'BAD_INPUT', message, path };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Validate the schema itself before looking at input, including branches the input never visits. */
function checkSchemaDefinition(schema, location, seen = new WeakSet()) {
  if (schema === true) return { ok: true };
  if (schema === false) return schemaError(`${location} 的 false schema 不允许用于工具输入`, location);
  if (!isObject(schema)) return schemaError(`${location} 必须是对象 schema 或 true`, location);
  if (seen.has(schema)) return schemaError(`${location} 的 schema 不允许循环引用`, location);
  seen.add(schema);
  try {
    for (const key of Object.keys(schema)) {
      if (!KEYWORDS.has(key)) return schemaError(`${location} 含不支持的 schema keyword：${key}`, `${location}.${key}`);
    }
    if (Object.hasOwn(schema, 'type')) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.length || types.some((type) => typeof type !== 'string' || !TYPES.has(type)) || new Set(types).size !== types.length) {
        return schemaError(`${location}.type 必须是受支持且不重复的类型或类型数组`, `${location}.type`);
      }
    }
    if (Object.hasOwn(schema, 'const') && schema.const === undefined) {
      return schemaError(`${location}.const 必须是 JSON 值`, `${location}.const`);
    }
    if (Object.hasOwn(schema, 'enum')) {
      if (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.some((value) => value === undefined)) {
        return schemaError(`${location}.enum 必须是非空 JSON 值数组`, `${location}.enum`);
      }
    }
    for (const key of ['minimum', 'maximum']) {
      if (Object.hasOwn(schema, key) && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
        return schemaError(`${location}.${key} 必须是有限数字`, `${location}.${key}`);
      }
    }
    if (schema.minimum !== undefined && schema.maximum !== undefined && schema.minimum > schema.maximum) {
      return schemaError(`${location} 的 minimum 不能大于 maximum`, location);
    }
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
      if (Object.hasOwn(schema, key) && !nonNegativeInteger(schema[key])) {
        return schemaError(`${location}.${key} 必须是非负整数`, `${location}.${key}`);
      }
    }
    if (schema.minLength !== undefined && schema.maxLength !== undefined && schema.minLength > schema.maxLength) {
      return schemaError(`${location} 的 minLength 不能大于 maxLength`, location);
    }
    if (schema.minItems !== undefined && schema.maxItems !== undefined && schema.minItems > schema.maxItems) {
      return schemaError(`${location} 的 minItems 不能大于 maxItems`, location);
    }
    if (Object.hasOwn(schema, 'pattern')) {
      if (typeof schema.pattern !== 'string') return schemaError(`${location}.pattern 必须是字符串`, `${location}.pattern`);
      try { new RegExp(schema.pattern, 'u'); } catch (e) {
        return schemaError(`${location}.pattern 不是合法正则：${String(e.message).slice(0, 120)}`, `${location}.pattern`);
      }
    }
    if (Object.hasOwn(schema, 'uniqueItems') && typeof schema.uniqueItems !== 'boolean') {
      return schemaError(`${location}.uniqueItems 必须是布尔值`, `${location}.uniqueItems`);
    }
    if (Object.hasOwn(schema, 'description') && typeof schema.description !== 'string') {
      return schemaError(`${location}.description 必须是字符串`, `${location}.description`);
    }
    if (Object.hasOwn(schema, 'required')) {
      if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string') || new Set(schema.required).size !== schema.required.length) {
        return schemaError(`${location}.required 必须是不重复的字段名字符串数组`, `${location}.required`);
      }
    }
    if (Object.hasOwn(schema, 'properties')) {
      if (!isObject(schema.properties)) return schemaError(`${location}.properties 必须是对象`, `${location}.properties`);
      for (const [key, sub] of Object.entries(schema.properties)) {
        const checked = checkSchemaDefinition(sub, `${location}.properties.${key}`, seen);
        if (!checked.ok) return checked;
      }
    }
    if (Object.hasOwn(schema, 'items')) {
      const checked = checkSchemaDefinition(schema.items, `${location}.items`, seen);
      if (!checked.ok) return checked;
    }
    if (Object.hasOwn(schema, 'additionalProperties') && schema.additionalProperties !== true && schema.additionalProperties !== false) {
      const checked = checkSchemaDefinition(schema.additionalProperties, `${location}.additionalProperties`, seen);
      if (!checked.ok) return checked;
    }
    return { ok: true };
  } finally {
    seen.delete(schema);
  }
}

function validateValue(value, schema, location) {
  if (schema === true) return { ok: true };
  if (Array.isArray(schema.type)) {
    if (!schema.type.some((type) => typeOk(value, type))) {
      return inputError(`${location} 类型应为 ${schema.type.join('|')}`, location);
    }
  } else if (schema.type && !typeOk(value, schema.type)) {
    return inputError(`${location} 类型应为 ${schema.type}`, location);
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    return inputError(`${location} 必须等于 ${JSON.stringify(schema.const)}`, location);
  }
  if (schema.enum && !schema.enum.some((item) => item === value)) {
    return inputError(`${location} 不在 ${schema.enum.join('|')} 中`, location);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) return inputError(`${location} 太短`, location);
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) return inputError(`${location} 太长`, location);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return inputError(`${location} 格式不符`, location);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return inputError(`${location} 不能小于 ${schema.minimum}`, location);
    if (schema.maximum !== undefined && value > schema.maximum) return inputError(`${location} 不能大于 ${schema.maximum}`, location);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return inputError(`${location} 条目太少`, location);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return inputError(`${location} 条目太多`, location);
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) return inputError(`${location} 有重复项`, location);
    if (schema.items !== undefined) for (let i = 0; i < value.length; i++) {
      const result = validateValue(value[i], schema.items, `${location}[${i}]`);
      if (!result.ok) return result;
    }
  }
  if (isObject(value)) {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return inputError(`${location} 缺 ${key}`, `${location}.${key}`);
    }
    for (const [key, sub] of Object.entries(props)) if (Object.prototype.hasOwnProperty.call(value, key)) {
      const result = validateValue(value[key], sub, `${location}.${key}`);
      if (!result.ok) return result;
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) continue;
      if (schema.additionalProperties === false) return inputError(`${location} 有未知字段：${key}`, `${location}.${key}`);
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const result = validateValue(value[key], schema.additionalProperties, `${location}.${key}`);
        if (!result.ok) return result;
      }
    }
  }
  return { ok: true };
}

export function validateSchema(value, schema, location = 'arguments') {
  const checked = checkSchemaDefinition(schema, location);
  if (!checked.ok) return checked;
  return validateValue(value, schema, location);
}

export function validationFailure(v) {
  const next = v.code === 'BAD_SCHEMA'
    ? '工具 inputSchema 配置非法；停止调用并交给维护方修复，不能把 schema 错误当输入通过'
    : '按 tools/list 的 inputSchema 传参；未知字段和占位身份均拒绝';
  return { ok: false, error: { code: v.code, message: v.message, path: v.path, next } };
}
