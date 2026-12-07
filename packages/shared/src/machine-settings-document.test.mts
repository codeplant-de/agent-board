import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractError, parseSealed, parseWireMachineSettings, parseWireSetMachineSettings } from './contract.mts';
import { deriveKeys, generateDataKey, open, seal } from './crypto.mts';
import {
  defaultMachineSettings,
  machineSettingsBinding,
  machineSettingsProblem,
  openMachineSettings,
  parseBoardHandover,
  parseBoardLabels,
  parseBoardLanes,
  parseBoardUsageLimits,
  parseMachineSettings,
  sealMachineSettings,
} from './machine-settings-document.mts';
import type { MachineSettingsDocument, OpenedMachineSettings } from './machine-settings-document.mts';
import type { Opener, Sealer } from './sealing.mts';
import { MACHINE_DEFAULTS, MAX_LANES } from './machine-settings.mts';

const keys = await deriveKeys(generateDataKey(), 'jascha');
const sealer: Sealer = (binding, text) => seal(keys, binding.field, binding.context, text);
const opener: Opener = async (binding, value) => {
  try {
    return await open(keys, binding.field, binding.context, value);
  } catch {
    return undefined;
  }
};

const problemOf = (opened: OpenedMachineSettings): string => ('problem' in opened ? opened.problem : '');

const DOCUMENT: MachineSettingsDocument = {
  version: 3,
  lanes: { general: { slots: 3, default: true }, reviews: { slots: 2 } },
  pauseAfterMinutes: 5,
  inactivityMinutes: 15,
  maxRunHours: 6,
  usageLimits: { fiveHour: 80, priority: 'high' },
  labels: { '/srv/app': 'App' },
};

test('the binding names the machine and the version', () => {
  assert.deepEqual(machineSettingsBinding('laptop', 3), {
    field: 'machine.settings',
    context: 'machine:laptop:settings:v3',
  });
  assert.throws(() => machineSettingsBinding('bad name', 1), ContractError);
  assert.throws(() => machineSettingsBinding('laptop', 0), ContractError);
});

test('the document is sealed for one machine and one version, and opens only as those', async () => {
  const wire = await sealMachineSettings(sealer, 'laptop', DOCUMENT);
  assert.doesNotThrow(() => parseSealed(wire, 'machine.settings', 'settings'));
  assert.deepEqual(await openMachineSettings(opener, 'laptop', 3, wire), { document: DOCUMENT, ignored: [] });
  for (const [machine, version] of [
    ['desktop', 3],
    ['laptop', 4],
    ['laptop', 2],
  ] as const)
    assert.ok('problem' in (await openMachineSettings(opener, machine, version, wire)), `${machine} v${version}`);
});

test('a document that says another version inside, or fails the checks, is unreadable', async () => {
  const relabelled = await seal(
    keys,
    'machine.settings',
    machineSettingsBinding('laptop', 3).context,
    JSON.stringify({ ...DOCUMENT, version: 2 }),
  );
  assert.match(problemOf(await openMachineSettings(opener, 'laptop', 3, relabelled)), /version 3 inside/);
  const plain = await openMachineSettings(opener, 'laptop', 3, 'not sealed');
  assert.ok('problem' in plain);
});

test('sealing refuses what the checks refuse', async () => {
  await assert.rejects(sealMachineSettings(sealer, 'laptop', { ...DOCUMENT, version: 0 }), ContractError);
  await assert.rejects(sealMachineSettings(sealer, 'laptop', { ...DOCUMENT, maxRunHours: 0 }), ContractError);
  assert.match(machineSettingsProblem({ ...DOCUMENT, lanes: {} }) ?? '', /at least one lane/);
  assert.equal(machineSettingsProblem(DOCUMENT), undefined);
});

test('a key left out takes its default, and an unknown key is refused', () => {
  assert.deepEqual(parseMachineSettings({}), defaultMachineSettings());
  assert.deepEqual(defaultMachineSettings().lanes, { general: { slots: 3, default: true } });
  assert.equal(parseMachineSettings({}).maxRunHours, MACHINE_DEFAULTS.maxRunHours);
  assert.throws(() => parseMachineSettings({ defaultCwd: '/x' }), /the settings has no setting "defaultCwd"/);
  assert.throws(() => parseMachineSettings([]), /must be an object/);
});

test('lanes: names, slots and at most one default', () => {
  assert.deepEqual(parseBoardLanes({ a: {}, b: { slots: 2, default: false } }), { a: { slots: 1 }, b: { slots: 2 } });
  assert.throws(() => parseBoardLanes({}), /at least one lane/);
  assert.throws(() => parseBoardLanes({ 'bad name': {} }), /lane name/);
  assert.throws(() => parseBoardLanes({ a: { slots: 0 } }), /lanes.a.slots must be a positive integer/);
  assert.throws(() => parseBoardLanes({ a: { slots: 1.5 } }), /positive integer/);
  assert.throws(() => parseBoardLanes({ a: { default: 'yes' } }), /true or false/);
  assert.throws(() => parseBoardLanes({ a: { default: true }, b: { default: true } }), /all marked default/);
  assert.throws(() => parseBoardLanes({ a: { skills: ['*'] } }), /has no setting "skills"/);
  assert.throws(() => parseBoardLanes({ a: { cwd: '/srv' } }), /lane.*setting of a directory/);
  const many = Object.fromEntries(Array.from({ length: MAX_LANES + 1 }, (_, index) => [`l${index}`, {}]));
  assert.throws(() => parseBoardLanes(many), /more than 20 lanes/);
});

test('usage limits: whole percents, and a priority that holds something', () => {
  assert.deepEqual(parseBoardUsageLimits({}), { priority: 'urgent' });
  assert.deepEqual(parseBoardUsageLimits({ fiveHour: 1, sevenDay: 100, priority: 'normal' }), {
    fiveHour: 1,
    sevenDay: 100,
    priority: 'normal',
  });
  assert.throws(() => parseBoardUsageLimits({ fiveHour: 0 }), /whole percent from 1 to 100/);
  assert.throws(() => parseBoardUsageLimits({ sevenDay: 101 }), /whole percent/);
  assert.throws(() => parseBoardUsageLimits({ priority: 'low' }), /must not be low/);
  assert.throws(() => parseBoardUsageLimits({ priority: 'soon' }), /one of urgent, high, normal/);
  assert.throws(() => parseBoardUsageLimits({ extra: 1 }), /has no setting "extra"/);
  assert.throws(() => parseBoardUsageLimits('x'), /must be an object/);
});

test('labels: an absolute path and a one-line label', () => {
  assert.deepEqual(parseBoardLabels({ '/srv/app': 'App' }), { '/srv/app': 'App' });
  assert.throws(() => parseBoardLabels({ 'srv/app': 'App' }), /absolute path/);
  assert.throws(() => parseBoardLabels({ '/srv/app': ' App' }), /label of 1 to 64/);
  assert.throws(() => parseBoardLabels({ '/srv/app': '' }), /label of 1 to 64/);
  assert.throws(() => parseBoardLabels([]), /must be an object/);
});

test('the wire shapes need a sealed document and a version one above the one replaced', async () => {
  const document = await sealMachineSettings(sealer, 'laptop', DOCUMENT);
  assert.deepEqual(parseWireMachineSettings(null), null);
  assert.deepEqual(parseWireMachineSettings({ version: 3, document }), { version: 3, document });
  assert.throws(() => parseWireMachineSettings({ version: 0, document }), /positive integer/);
  assert.throws(() => parseWireMachineSettings({ version: 3, document: 'plain' }), ContractError);
  assert.deepEqual(parseWireSetMachineSettings({ document, version: 3, expectedVersion: 2 }), {
    document,
    version: 3,
    expectedVersion: 2,
  });
  assert.throws(
    () => parseWireSetMachineSettings({ document, version: 3, expectedVersion: 3 }),
    /expectedVersion \+ 1/,
  );
  assert.throws(() => parseWireSetMachineSettings({ document, version: 1, expectedVersion: -1 }), /0 or more/);
  assert.throws(
    () => parseWireSetMachineSettings({ document, version: 3, expectedVersion: 2, extra: 1 }),
    ContractError,
  );
});

test('a document with keys this reader does not know opens with them noted, while wrong values and strict writers still refuse', async () => {
  const context = machineSettingsBinding('laptop', 3).context;
  const newer = await seal(
    keys,
    'machine.settings',
    context,
    JSON.stringify({ ...DOCUMENT, future: 1, lanes: { general: { slots: 2, cwd: '/srv', burst: true } } }),
  );
  const opened = await openMachineSettings(opener, 'laptop', 3, newer);
  assert.ok('document' in opened);
  assert.equal(opened.document.lanes['general']?.slots, 2);
  assert.equal(opened.ignored.length, 2, 'the first unknown key of the document and of each lane');
  assert.match(opened.ignored.join(), /"future"/);
  assert.match(opened.ignored.join(), /lanes\.general.*"cwd"/);
  const bad = await seal(keys, 'machine.settings', context, JSON.stringify({ ...DOCUMENT, maxRunHours: 0, future: 1 }));
  assert.match(problemOf(await openMachineSettings(opener, 'laptop', 3, bad)), /maxRunHours/);
  assert.throws(() => parseMachineSettings({ lanes: { a: { cwd: '/x' } } }), /the `lane` setting of a directory/);
  assert.throws(() => parseMachineSettings({ future: 1 }), /no setting "future"/);
});

test('a first save may carry any version from 1, a later one only the next', () => {
  const document = 'abe1.' + 'A'.repeat(40);
  assert.equal(parseWireSetMachineSettings({ document, version: 6, expectedVersion: 0 }).version, 6);
  assert.throws(() => parseWireSetMachineSettings({ document, version: 0, expectedVersion: 0 }), ContractError);
  assert.throws(() => parseWireSetMachineSettings({ document, version: 6, expectedVersion: 3 }), ContractError);
});

test('the hand-over setting takes the defaults of the keys it leaves out, and refuses what is out of its range', () => {
  assert.deepEqual(parseBoardHandover({}), { afterMinutes: 50, minContextTokens: 40_000 });
  assert.deepEqual(parseBoardHandover({ afterMinutes: 5, minContextTokens: 0 }), {
    afterMinutes: 5,
    minContextTokens: 0,
  });
  assert.deepEqual(parseBoardHandover({ afterMinutes: 54, minContextTokens: 2_000_000 }), {
    afterMinutes: 54,
    minContextTokens: 2_000_000,
  });
  for (const bad of [{ afterMinutes: 4 }, { afterMinutes: 55 }, { afterMinutes: 50.5 }, { afterMinutes: '50' }])
    assert.throws(() => parseBoardHandover(bad), /handover\.afterMinutes/);
  for (const bad of [{ minContextTokens: -1 }, { minContextTokens: 2_000_001 }])
    assert.throws(() => parseBoardHandover(bad), /handover\.minContextTokens/);
  assert.throws(() => parseBoardHandover('on'), /must be an object/);
  const ignored: string[] = [];
  assert.deepEqual(parseBoardHandover({ afterMinutes: 30, later: 1 }, ignored), {
    afterMinutes: 30,
    minContextTokens: 40_000,
  });
  assert.equal(ignored.length, 1);
  assert.match(ignored[0] ?? '', /later/);
});

test('a document without the handover key has none, and one with it keeps it', () => {
  assert.equal('handover' in parseMachineSettings({ lanes: { general: { slots: 1, default: true } } }), false);
  assert.deepEqual(parseMachineSettings({ lanes: { general: { slots: 1, default: true } }, handover: {} }).handover, {
    afterMinutes: 50,
    minContextTokens: 40_000,
  });
});
