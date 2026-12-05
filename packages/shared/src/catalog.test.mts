import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogProblem,
  cleanCatalogText,
  isSafeSkillName,
  machineCatalogJson,
  parseMachineCatalog,
} from './catalog.mts';
import type { MachineCatalog } from './catalog.mts';

const CATALOG: MachineCatalog = {
  claude: '2.1.326',
  models: [
    { value: 'opus', label: 'Opus', description: 'The big one' },
    { value: 'haiku', label: 'Haiku' },
  ],
  skills: [{ name: 'review-pr', description: 'Review a pull request', argumentHint: '<number>' }, { name: 'docx' }],
  dirs: { '/work/app': [{ name: 'deploy', description: 'Ship it' }] },
};

test('skill names are letters, digits and _ . : -, start alphanumeric and are at most 100 characters', () => {
  for (const good of ['review-pr', 'a', 'plugin:docx', 'v1.2_x', 'x'.repeat(100)])
    assert.ok(isSafeSkillName(good), good);
  for (const bad of ['', '-x', '.x', ':x', 'a b', 'claude.ai Notion:search (MCP)', 'a/b', 'a\nb', 'x'.repeat(101)])
    assert.ok(!isSafeSkillName(bad), bad);
});

test('cleaning strips control characters, collapses whitespace and cuts to the limit', () => {
  assert.equal(cleanCatalogText('  one \n two\t\tthree\u0007four ', 100), 'one two three four');
  assert.equal(cleanCatalogText('abcdef', 3), 'abc');
  assert.equal(cleanCatalogText('ab  cd', 3), 'ab');
  assert.equal(cleanCatalogText('😀😀😀', 2), '😀😀');
  assert.equal(cleanCatalogText(' \n\u0001 ', 10), '');
});

test('the document has its known fields in a fixed order, whatever the input has more', () => {
  assert.equal(
    machineCatalogJson(CATALOG),
    '{"claude":"2.1.326","models":[{"value":"opus","label":"Opus","description":"The big one"},{"value":"haiku","label":"Haiku"}],' +
      '"skills":[{"name":"review-pr","description":"Review a pull request","argumentHint":"<number>"},{"name":"docx"}],' +
      '"dirs":{"/work/app":[{"name":"deploy","description":"Ship it"}]}}',
  );
  const noisy = { ...CATALOG, skills: [{ argumentHint: 'x', name: 'a', extra: 1 }] };
  assert.equal(
    machineCatalogJson(noisy),
    machineCatalogJson({ ...CATALOG, skills: [{ name: 'a', argumentHint: 'x' }] }),
  );
  assert.equal(machineCatalogJson({ models: [], skills: [], dirs: {} }), '{"models":[],"skills":[],"dirs":{}}');
});

test('a catalogue document parses back to the catalogue', () => {
  assert.deepEqual(parseMachineCatalog(JSON.parse(machineCatalogJson(CATALOG))), CATALOG);
  assert.deepEqual(parseMachineCatalog({}), { models: [], skills: [], dirs: {} });
});

test('the lane names of a machine are part of the document, in order, and are checked when it is read', () => {
  const withLanes = { ...CATALOG, lanes: ['general', 'reviews'] };
  assert.ok(machineCatalogJson(withLanes).endsWith(',"lanes":["general","reviews"]}'));
  assert.deepEqual(parseMachineCatalog(JSON.parse(machineCatalogJson(withLanes))), withLanes);
  assert.equal(machineCatalogJson({ ...CATALOG, lanes: [] }), machineCatalogJson(CATALOG), 'none leaves the key out');
  assert.deepEqual(parseMachineCatalog({ lanes: ['ok', 'not a lane', 3, 'x;y', 'fine-2'] })?.lanes, ['ok', 'fine-2']);
  assert.equal(parseMachineCatalog({ lanes: 'general' }), undefined);
  assert.equal(parseMachineCatalog({ lanes: Array.from({ length: 21 }, (_, i) => `l${i}`) }), undefined);
  assert.equal(
    catalogProblem({ ...CATALOG, lanes: Array.from({ length: 21 }, (_, i) => `l${i}`) }),
    'more than 20 lanes',
  );
  assert.match(catalogProblem({ ...CATALOG, lanes: ['not a lane'] }) ?? '', /not of its shape/);
});

test('a document of another shape or over a cap is unreadable', () => {
  for (const bad of [
    null,
    [],
    'x',
    { models: 'opus' },
    { skills: {} },
    { dirs: [] },
    { dirs: { '/a': 'x' } },
    { models: Array.from({ length: 51 }, () => ({ value: 'opus' })) },
    { skills: Array.from({ length: 501 }, (_, i) => ({ name: `s${i}` })) },
    { dirs: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`/d${i}`, [{ name: 'a' }]])) },
    { dirs: { '/a': Array.from({ length: 201 }, (_, i) => ({ name: `s${i}` })) } },
  ])
    assert.equal(parseMachineCatalog(bad), undefined, JSON.stringify(bad).slice(0, 60));
  assert.equal(
    parseMachineCatalog({ skills: Array.from({ length: 500 }, (_, i) => ({ name: `s${i}` })) })?.skills.length,
    500,
  );
});

test('an entry or text of the wrong shape is dropped, not the document', () => {
  const parsed = parseMachineCatalog({
    claude: 'x'.repeat(65),
    models: [
      { value: 'default', label: 'Default' },
      { value: 'bad value' },
      'x',
      { value: 'opus', label: '', description: 'a\nb' },
    ],
    skills: [
      { name: 'ok', description: 5, argumentHint: ' padded ' },
      { name: 'claude.ai Notion:x (MCP)' },
      { name: 7 },
      null,
      { name: 'long', description: 'x'.repeat(201), argumentHint: 'x'.repeat(101) },
    ],
    dirs: { relative: [{ name: 'a' }], '/empty': [], '/a': [{ name: 'b' }, { description: 'nameless' }] },
    later: 'keys are ignored',
  });
  assert.deepEqual(parsed, {
    models: [
      { value: 'default', label: 'Default' },
      { value: 'opus', label: 'opus' },
    ],
    skills: [{ name: 'ok' }, { name: 'long' }],
    dirs: { '/a': [{ name: 'b' }] },
  });
});

test('a catalogue the board would not take has a problem, one it takes has none', () => {
  assert.equal(catalogProblem(CATALOG), undefined);
  assert.match(
    catalogProblem({ ...CATALOG, models: Array.from({ length: 51 }, () => CATALOG.models[0]!) }) ?? '',
    /50 models/,
  );
  assert.match(catalogProblem({ ...CATALOG, skills: [{ name: 'has space' }] }) ?? '', /not of its shape/);
  assert.match(
    catalogProblem({ ...CATALOG, skills: [{ name: 'a', description: 'two\nlines' }] }) ?? '',
    /not of its shape/,
  );
  assert.match(catalogProblem({ ...CATALOG, dirs: { relative: [{ name: 'a' }] } }) ?? '', /not of its shape/);
  assert.match(catalogProblem({ ...CATALOG, dirs: { '/a': [] } }) ?? '', /not of its shape/);
  assert.match(catalogProblem({ ...CATALOG, claude: '' }) ?? '', /not of its shape/);
});

test('the agents part carries the applied version, a hash per agent and the replaced names, and loses only itself when broken', () => {
  const hash = 'a'.repeat(64);
  const catalog: MachineCatalog = {
    models: [],
    skills: [],
    dirs: {},
    agents: { version: 3, hashes: { writer: hash, reviewer: hash }, replaced: ['writer'] },
  };
  assert.equal(catalogProblem(catalog), undefined);
  const json = machineCatalogJson(catalog);
  assert.match(json, /"agents":\{"version":3,"hashes":\{"reviewer":"a+","writer":"a+"\},"replaced":\["writer"\]\}/);
  assert.deepEqual(parseMachineCatalog(JSON.parse(json))?.agents, {
    version: 3,
    hashes: { reviewer: hash, writer: hash },
    replaced: ['writer'],
  });
  const kept = parseMachineCatalog({
    models: [],
    agents: { version: null, hashes: { ok: hash, 'Bad Name': hash, short: 'abc' }, replaced: ['ok', 7] },
  });
  assert.deepEqual(kept?.agents, { version: null, hashes: { ok: hash }, replaced: ['ok'] });
  assert.equal(
    parseMachineCatalog({ models: [], agents: { version: 0, hashes: {}, replaced: [] } })?.agents,
    undefined,
  );
  assert.ok(parseMachineCatalog({ models: [], agents: 'x' }) !== undefined, 'a broken agents part loses only itself');
});

test('the agent errors, the settings status and the update policy are part of the document, and lose only themselves when broken', () => {
  const catalog: MachineCatalog = {
    models: [],
    skills: [],
    dirs: {},
    agents: { version: null, hashes: {}, replaced: [], errors: { writer: 'agents.writer has no key "tool"' } },
    settings: { applied: 3, error: 'the board settings v4 are refused' },
    autoUpdate: 'always',
  };
  assert.equal(catalogProblem(catalog), undefined);
  assert.deepEqual(parseMachineCatalog(JSON.parse(machineCatalogJson(catalog))), catalog);
  assert.match(
    machineCatalogJson(catalog),
    /"settings":\{"applied":3,"error":"the board settings v4 are refused"\},"autoUpdate":"always"\}$/,
  );
  const none = parseMachineCatalog({ models: [], settings: { applied: null }, autoUpdate: 'never' });
  assert.deepEqual(none?.settings, { applied: null });
  assert.equal(none?.autoUpdate, 'never');
  for (const settings of [{ applied: 0 }, { applied: 'x' }, 'x', { error: 'no applied' }])
    assert.equal(parseMachineCatalog({ models: [], settings })?.settings, undefined, JSON.stringify(settings));
  assert.equal(parseMachineCatalog({ models: [], autoUpdate: 'sometimes' })?.autoUpdate, undefined);
  const hash = 'a'.repeat(64);
  const kept = parseMachineCatalog({
    models: [],
    agents: {
      version: 1,
      hashes: { ok: hash },
      replaced: [],
      errors: { ok: 'fine', 'Bad Name': 'x', other: 'a\nb', third: 5 },
    },
  });
  assert.deepEqual(kept?.agents?.errors, { ok: 'fine' });
  assert.equal(
    parseMachineCatalog({ models: [], agents: { version: 1, hashes: {}, replaced: [] } })?.agents?.errors,
    undefined,
  );
  assert.equal(
    catalogProblem({ ...catalog, settings: { applied: 1, error: 'a\nb' } })?.includes('not of its shape'),
    true,
  );
});
