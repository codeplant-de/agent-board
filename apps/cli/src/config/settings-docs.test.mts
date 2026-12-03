import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderDirsTable, renderKeysTable, withSettingsDocs } from './settings-docs.mts';

const setupDoc = readFileSync(new URL('../../../../docs/setup.md', import.meta.url), 'utf8');

test('the settings tables in docs/setup.md are the generated ones; run `pnpm --filter @agent-board/cli run docs` when this fails', () => {
  assert.equal(withSettingsDocs(setupDoc), setupDoc);
});

test('the tables list every key, link where the registry has a section, and pad their cells like prettier', () => {
  const keys = renderKeysTable().split('\n');
  assert.equal(keys.length, 2 + 13);
  assert.ok(
    keys.some((line) => /^\| `maxRunHours` +\| A run is stopped after this long, however busy\. +\| 6 +\|$/.test(line)),
  );
  assert.ok(keys.some((line) => line.includes('See [Lanes](workers.md#lanes).')));
  assert.ok(keys.some((line) => line.includes('See [Machine names](#machine-names).')));
  assert.equal(new Set(keys.map((line) => line.length)).size, 1, 'one width for every row');
  assert.equal(renderDirsTable().split('\n').length, 2 + 5);
  assert.ok(renderDirsTable().includes('See [ciIgnore](#ciignore).'));
});

test('a doc without the markers is refused', () => {
  assert.throws(() => withSettingsDocs('# nothing'), /no block between/);
});
