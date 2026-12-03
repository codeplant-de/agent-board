import { childSettings, isNamedEntry, machineSetting } from './machine-settings.mts';
import type { JsonValue, MachineSetting } from './machine-settings.mts';

export const CONFIG_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';

type JsonSchema = { [key: string]: JsonValue };

const lastSegment = (path: string): string => path.split('.').at(-1) ?? '';

function stringConstraints(setting: MachineSetting): JsonSchema {
  if (setting.trimmed === true) return {};
  return {
    ...(setting.minLength === undefined ? {} : { minLength: setting.minLength }),
    ...(setting.maxLength === undefined ? {} : { maxLength: setting.maxLength }),
    ...(setting.pattern === undefined ? {} : { pattern: setting.pattern }),
  };
}

function typeOf(setting: MachineSetting): JsonValue {
  const types = [setting.type, ...(setting.alsoTypes ?? []), ...(setting.nullable === true ? ['null'] : [])];
  return types.length === 1 ? setting.type : types;
}

function nodeOf(setting: MachineSetting): JsonSchema {
  // The tuning keys live on the board: the file is not offered them, and an editor flags a label in a `dirs` entry.
  const children = childSettings(setting.path).filter((child) => child.scope === 'local');
  const named = children.find((child) => isNamedEntry(child.path));
  const fixed = children.filter((child) => !isNamedEntry(child.path));
  const required = fixed.filter((child) => child.required === true).map((child) => lastSegment(child.path));
  return {
    type: typeOf(setting),
    description: setting.description,
    ...(setting.default === undefined ? {} : { default: setting.default }),
    ...(setting.enum === undefined ? {} : { enum: [...setting.enum] }),
    ...(setting.minimum === undefined ? {} : { minimum: setting.minimum }),
    ...(setting.maximum === undefined ? {} : { maximum: setting.maximum }),
    ...(setting.type === 'string' ? stringConstraints(setting) : {}),
    ...(setting.minItems === undefined ? {} : { minItems: setting.minItems }),
    ...(setting.maxItems === undefined ? {} : { maxItems: setting.maxItems }),
    ...(setting.type === 'array'
      ? {
          items: {
            type: 'string',
            ...(setting.items?.minLength === undefined ? {} : { minLength: setting.items.minLength }),
            ...(setting.items?.maxLength === undefined ? {} : { maxLength: setting.items.maxLength }),
            ...(setting.items?.pattern === undefined ? {} : { pattern: setting.items.pattern }),
          },
        }
      : {}),
    ...(setting.minProperties === undefined ? {} : { minProperties: setting.minProperties }),
    ...(setting.maxProperties === undefined ? {} : { maxProperties: setting.maxProperties }),
    ...(setting.type === 'object' ? objectParts(setting, fixed, named, required) : {}),
  };
}

function objectParts(
  setting: MachineSetting,
  fixed: MachineSetting[],
  named: MachineSetting | undefined,
  required: string[],
): JsonSchema {
  if (named !== undefined)
    return {
      ...(setting.keyPattern === undefined ? {} : { propertyNames: { pattern: setting.keyPattern } }),
      additionalProperties: nodeOf(named),
    };
  return {
    properties: Object.fromEntries(fixed.map((child) => [lastSegment(child.path), nodeOf(child)])),
    ...(required.length === 0 ? {} : { required }),
    // Only where the CLI refuses an unknown key. Elsewhere it ignores one with a warning, and the schema must not refuse
    // what the CLI accepts.
    ...(setting.unknownKeys === 'error' ? { additionalProperties: false } : {}),
  };
}

/** The JSON Schema (draft 2020-12) of config.json, generated from the registry of machine settings that live in the file. */
export function machineConfigSchema(): JsonSchema {
  const root = machineSetting('');
  if (root === undefined) throw new Error('the machine settings have no root entry');
  const { properties, ...rest } = nodeOf(root);
  return {
    $schema: CONFIG_SCHEMA_DIALECT,
    title: 'agent-board config.json',
    ...rest,
    properties: {
      $schema: {
        type: 'string',
        description: 'The JSON Schema of this file, for editor completion. `board config schema --write` writes it.',
      },
      ...(properties as JsonSchema),
    },
  };
}
