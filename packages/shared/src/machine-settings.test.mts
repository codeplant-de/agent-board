import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MACHINE_SETTINGS,
  TOP_LEVEL_KEYS,
  childKeys,
  isNamedEntry,
  limitsOf,
  machineConfigSchema,
  machineSetting,
  settingOfKey,
} from './index.mts';

const parentOf = (path: string): string => path.split('.').slice(0, -1).join('.');

test('every setting has one entry, a parent entry that is an object, and a description', () => {
  const paths = MACHINE_SETTINGS.map((setting) => setting.path);
  assert.equal(new Set(paths).size, paths.length);
  for (const setting of MACHINE_SETTINGS) {
    assert.ok(setting.description.length > 0, setting.path);
    assert.ok(!setting.description.includes('\n'), `${setting.path}: one line`);
    if (setting.path === '') continue;
    assert.equal(machineSetting(parentOf(setting.path))?.type, 'object', setting.path);
  }
});

test('the top-level keys are the ones the parser reads, in the order its messages list them', () => {
  assert.deepEqual(TOP_LEVEL_KEYS, [
    'machine',
    'lanes',
    'defaultCwd',
    'pauseAfterMinutes',
    'inactivityMinutes',
    'maxRunHours',
    'autoUpdate',
    'agents',
    'repos',
    'dirs',
    'usageLimits',
    'titlePrompt',
    'intakeScripts',
  ]);
  assert.ok(!TOP_LEVEL_KEYS.includes('intake'), 'the removed intake key is not a setting');
});

test('a typed key finds its setting, a name with dots included, and the longest registry path wins', () => {
  assert.equal(settingOfKey('maxRunHours')?.path, 'maxRunHours');
  assert.equal(settingOfKey('lanes.reviews.slots')?.path, 'lanes.<name>.slots');
  assert.equal(settingOfKey('lanes.docs.v2.cwd')?.path, 'lanes.<name>.cwd');
  assert.equal(settingOfKey('dirs.~/work/app.js.ciIgnore')?.path, 'dirs.<path>.ciIgnore');
  assert.equal(settingOfKey('repos.acme/app.js')?.path, 'repos.<owner/name>');
  assert.equal(settingOfKey('agents.<name>.tools')?.path, 'agents.<name>.tools');
  assert.equal(settingOfKey('agents.reviewer')?.path, 'agents.<name>');
  assert.equal(settingOfKey('nope'), undefined);
  assert.equal(settingOfKey('maxRunHours.x'), undefined);
});

test('named entries and fixed keys are told apart', () => {
  assert.ok(isNamedEntry('lanes.<name>') && !isNamedEntry('lanes') && !isNamedEntry('lanes.<name>.slots'));
  assert.deepEqual(childKeys('lanes'), []);
  assert.deepEqual(childKeys('lanes.<name>'), ['slots', 'default', 'cwd']);
  assert.deepEqual(childKeys('usageLimits'), ['fiveHour', 'sevenDay', 'priority']);
});

test('limits read as short phrases', () => {
  const limits = (path: string): string[] => limitsOf(machineSetting(path)!);
  assert.deepEqual(limits('usageLimits.fiveHour'), ['1 to 100']);
  assert.deepEqual(limits('maxRunHours'), ['at least 1']);
  assert.deepEqual(limits('usageLimits.priority'), ['one of urgent, high, normal']);
  assert.deepEqual(limits('titlePrompt'), ['1 to 2000 characters']);
  assert.deepEqual(limits('dirs.<path>.ciIgnore'), ['1 to 20 items', 'each at most 100 characters']);
  assert.deepEqual(limits('dirs'), ['at most 200 entries']);
  assert.deepEqual(limits('defaultCwd'), []);
});

test('every pattern of the registry is a regular expression a JSON Schema validator reads', () => {
  for (const setting of MACHINE_SETTINGS)
    for (const pattern of [setting.pattern, setting.keyPattern, setting.items?.pattern])
      if (pattern !== undefined) assert.doesNotThrow(() => new RegExp(pattern, 'u'), `${setting.path}: ${pattern}`);
});

test('the schema is draft 2020-12, names itself, and is strict only where the CLI refuses', () => {
  const schema = machineConfigSchema() as Record<string, any>;
  assert.equal(schema['$schema'], 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema['properties']['$schema'].type, 'string');
  assert.deepEqual(
    Object.keys(schema['properties']),
    ['$schema', ...TOP_LEVEL_KEYS],
    'one property per key, in the order of the registry',
  );
  assert.equal(schema['additionalProperties'], undefined, 'the top level only warns about an unknown key');
  assert.equal(schema['properties']['lanes'].additionalProperties.additionalProperties, undefined);
  assert.equal(schema['properties']['usageLimits'].additionalProperties, undefined);
  assert.equal(schema['properties']['agents'].additionalProperties.additionalProperties, false);
  assert.equal(schema['properties']['dirs'].additionalProperties.additionalProperties, false);
  assert.equal(schema['properties']['intakeScripts'].additionalProperties.additionalProperties, false);
  assert.deepEqual(schema['properties']['agents'].additionalProperties.required, ['description', 'tools']);
  assert.deepEqual(schema['properties']['usageLimits'].properties.priority.enum, ['urgent', 'high', 'normal']);
  assert.equal(schema['properties']['maxRunHours'].default, 6);
});
