import { isRecord } from '@agent-board/shared';

// The part of JSON Schema that config.schema.json uses, enough to tell a config from a mistake without a validator dependency.
export function schemaProblems(schema: unknown, value: unknown, at = ''): string[] {
  if (!isRecord(schema)) return [];
  const where = at === '' ? 'the config' : at;
  const types = [schema['type']].flat();
  if (value === null && types.includes('null')) return [];
  const accepted = types.filter((candidate) => candidate !== 'null');
  const type = accepted.length === 1 ? accepted[0] : undefined;
  if (accepted.length > 1 && !accepted.some((candidate) => typeof value === candidate))
    return [`${where} must be one of ${accepted.join(', ')}`];
  if (type === 'integer' && !Number.isInteger(value)) return [`${where} must be an integer`];
  if (type === 'string' && typeof value !== 'string') return [`${where} must be a string`];
  if (type === 'boolean' && typeof value !== 'boolean') return [`${where} must be a boolean`];
  if (type === 'array' && !Array.isArray(value)) return [`${where} must be an array`];
  if (type === 'object' && !isRecord(value)) return [`${where} must be an object`];
  const problems: string[] = [];
  const enumeration = schema['enum'];
  if (Array.isArray(enumeration) && !enumeration.includes(value)) problems.push(`${where} is not an allowed value`);
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum'])
      problems.push(`${where} is below its minimum`);
    if (typeof schema['maximum'] === 'number' && value > schema['maximum'])
      problems.push(`${where} is above its maximum`);
  }
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    if (typeof schema['minLength'] === 'number' && length < schema['minLength']) problems.push(`${where} is too short`);
    if (typeof schema['maxLength'] === 'number' && length > schema['maxLength']) problems.push(`${where} is too long`);
    if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern'], 'u').test(value))
      problems.push(`${where} does not match ${schema['pattern']}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems'])
      problems.push(`${where} has too few items`);
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems'])
      problems.push(`${where} has too many items`);
    value.forEach((item, index) => problems.push(...schemaProblems(schema['items'], item, `${where}[${index}]`)));
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (typeof schema['minProperties'] === 'number' && keys.length < schema['minProperties'])
      problems.push(`${where} has too few keys`);
    if (typeof schema['maxProperties'] === 'number' && keys.length > schema['maxProperties'])
      problems.push(`${where} has too many keys`);
    const required = schema['required'];
    if (Array.isArray(required))
      for (const key of required)
        if (typeof key === 'string' && !(key in value)) problems.push(`${where} lacks ${key}`);
    const names = schema['propertyNames'];
    for (const key of keys) {
      problems.push(...(isRecord(names) ? schemaProblems(names, key, `a key of ${where}`) : []));
      const properties = schema['properties'];
      const known = isRecord(properties) ? properties[key] : undefined;
      const extra = schema['additionalProperties'];
      if (known !== undefined) problems.push(...schemaProblems(known, value[key], `${at}.${key}`.replace(/^\./, '')));
      else if (extra === false) problems.push(`${where} has no key ${key}`);
      else if (isRecord(extra)) problems.push(...schemaProblems(extra, value[key], `${at}.${key}`.replace(/^\./, '')));
    }
  }
  return problems;
}
