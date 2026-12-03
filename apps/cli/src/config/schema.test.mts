import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  SCHEMA_FILE,
  SCHEMA_REF,
  configSchema,
  configSchemaText,
  isCurrentSchemaText,
  schemaFileOf,
} from './schema.mts';

const committed = readFileSync(new URL('../../config.schema.json', import.meta.url), 'utf8');

test('apps/cli/config.schema.json is the generated schema; run `pnpm --filter @agent-board/cli run docs` when this fails', () => {
  assert.equal(committed, configSchemaText());
});

test('the schema file sits beside config.json, and the reference names it', () => {
  assert.equal(
    schemaFileOf('/home/me/.config/agent-board/config.json'),
    join('/home/me/.config/agent-board', SCHEMA_FILE),
  );
  assert.equal(SCHEMA_REF, './config.schema.json');
  assert.equal(configSchema()['$schema'], 'https://json-schema.org/draft/2020-12/schema');
});

test('a schema file is current when it holds the schema, whatever its formatting', () => {
  assert.ok(isCurrentSchemaText(configSchemaText()));
  assert.ok(isCurrentSchemaText(JSON.stringify(configSchema())));
  assert.ok(!isCurrentSchemaText(JSON.stringify({ ...configSchema(), title: 'old' })));
  assert.ok(!isCurrentSchemaText('{ nope'));
});
