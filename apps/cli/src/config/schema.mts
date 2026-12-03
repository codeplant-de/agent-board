import { dirname, join } from 'node:path';
import { machineConfigSchema } from '@agent-board/shared';

// The schema is generated from the registry of machine settings at run time, not read from a file: the CLI is one compiled binary.
export const SCHEMA_FILE = 'config.schema.json';

/** What config.json's `$schema` says to name the file beside it. */
export const SCHEMA_REF = `./${SCHEMA_FILE}`;

export const schemaFileOf = (configFile: string): string => join(dirname(configFile), SCHEMA_FILE);

export const configSchema = (): Record<string, unknown> => machineConfigSchema();

/** The schema as the file holds it, and as docs and `board config schema` print it. */
export const configSchemaText = (): string => `${JSON.stringify(configSchema(), null, 2)}\n`;

/** Whether the text of a schema file is the schema this CLI knows; formatting does not count. */
export function isCurrentSchemaText(text: string): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(configSchema());
  } catch {
    return false;
  }
}
