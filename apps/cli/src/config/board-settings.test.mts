import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultMachineSettings } from '@agent-board/shared';
import type { MachineSettings } from '@agent-board/shared';
import { fakeBackend } from '../__tests__/helpers/fakes.mts';
import { BackendError } from '../backend/backend.mts';
import {
  SETTINGS_CACHE_FILE,
  catalogSettingsOf,
  parseBoardSettingsState,
  readBoardSettingsState,
  settingsCacheOf,
  syncMachineSettings,
  writeBoardSettingsState,
} from './board-settings.mts';

function fixture(context: TestContext): { dir: string; configFile: string; logs: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'board-settings-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, configFile: join(dir, 'config.json'), logs: [] };
}

const SETTINGS: MachineSettings = { ...defaultMachineSettings(), maxRunHours: 9, labels: { '/srv/a': 'A' } };

test('the cache is written beside config.json with mode 600, read back as it was, and leaves no temp file', (context) => {
  const fx = fixture(context);
  writeBoardSettingsState(fx.configFile, { version: 3, settings: SETTINGS });
  assert.equal(settingsCacheOf(fx.configFile), join(fx.dir, SETTINGS_CACHE_FILE));
  assert.equal(statSync(settingsCacheOf(fx.configFile)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(fx.dir), [SETTINGS_CACHE_FILE]);
  assert.deepEqual(readBoardSettingsState(fx.configFile), { version: 3, settings: SETTINGS });
  writeBoardSettingsState(fx.configFile, { version: 3, settings: SETTINGS, problem: 'refused' });
  assert.equal(readBoardSettingsState(fx.configFile).problem, 'refused');
});

test('without a cache, or with a damaged one, the machine has the defaults and nothing applied', (context) => {
  const fx = fixture(context);
  assert.deepEqual(readBoardSettingsState(fx.configFile), { version: null, settings: defaultMachineSettings() });
  for (const text of [
    '{ nope',
    '[]',
    '{"version":0,"settings":{}}',
    '{"version":2,"settings":{"lanes":3}}',
    '{"version":2}',
  ]) {
    writeFileSync(settingsCacheOf(fx.configFile), text);
    const state = readBoardSettingsState(fx.configFile);
    assert.equal(state.version, null, text);
    assert.deepEqual(state.settings, defaultMachineSettings());
  }
  const damaged = parseBoardSettingsState('{ nope');
  assert.match(damaged.problem ?? '', /damaged/);
  assert.deepEqual(parseBoardSettingsState('{"version":null,"problem":"x"}'), {
    version: null,
    settings: defaultMachineSettings(),
    problem: 'x',
  });
});

test('a newer version is fetched, checked and applied; the same version is not fetched again', async (context) => {
  const fx = fixture(context);
  const backend = fakeBackend([]);
  const deps = { backend, machine: 'here', configFile: fx.configFile, log: (line: string) => fx.logs.push(line) };
  assert.equal(await syncMachineSettings(deps), 'none', 'a board with no document');
  backend.boardSettings.held = { version: 2, document: { version: 2, ...SETTINGS } };
  assert.equal(await syncMachineSettings(deps), 'applied');
  assert.deepEqual(readBoardSettingsState(fx.configFile), { version: 2, settings: SETTINGS });
  assert.deepEqual(fx.logs, ['APPLIED settings v2']);
  assert.equal(await syncMachineSettings(deps), 'current');
});

test('a document that is refused, missing or not newer keeps what is applied and records why', async (context) => {
  const fx = fixture(context);
  const backend = fakeBackend([]);
  const deps = { backend, machine: 'here', configFile: fx.configFile, log: (line: string) => fx.logs.push(line) };
  backend.boardSettings.held = { version: 1, unreadable: true, problem: 'it does not open' };
  assert.equal(await syncMachineSettings(deps), 'kept');
  assert.deepEqual(fx.logs, ["WARN the board's settings v1 are refused: it does not open; keeping the defaults"]);
  assert.equal(readBoardSettingsState(fx.configFile).version, null);
  assert.match(readBoardSettingsState(fx.configFile).problem ?? '', /refused: it does not open/);

  writeBoardSettingsState(fx.configFile, { version: 4, settings: SETTINGS });
  backend.boardSettings.held = { version: 3, document: { version: 3, ...defaultMachineSettings() } };
  assert.equal(await syncMachineSettings(deps), 'current');
  assert.equal(fx.logs.at(-1), 'WARN the board names settings v3, older than v4 applied here; keeping v4');
  assert.equal(readBoardSettingsState(fx.configFile).settings.maxRunHours, 9);

  backend.boardSettings.reported = 6;
  backend.boardSettings.held = null;
  assert.equal(await syncMachineSettings(deps), 'kept', 'the answer names a version the board does not serve');
  assert.match(fx.logs.at(-1) ?? '', /names settings v6 but serves none; keeping settings v4/);
  assert.equal(readBoardSettingsState(fx.configFile).version, 4);

  backend.boardSettings.held = { version: 4, document: { version: 4, ...defaultMachineSettings() } };
  backend.boardSettings.reported = 5;
  assert.equal(await syncMachineSettings(deps), 'kept', 'a document that is not newer than the applied one');
  assert.match(fx.logs.at(-1) ?? '', /serves settings v4, not newer than v4 applied here/);
});

test('applying a good version clears the recorded problem, and so does the board settling on the applied one', async (context) => {
  const fx = fixture(context);
  const backend = fakeBackend([]);
  const deps = { backend, machine: 'here', configFile: fx.configFile, log: () => undefined };
  writeBoardSettingsState(fx.configFile, { version: 2, settings: SETTINGS, problem: 'v3 refused' });
  backend.boardSettings.held = { version: 4, document: { version: 4, ...SETTINGS } };
  assert.equal(await syncMachineSettings(deps), 'applied');
  assert.equal(readBoardSettingsState(fx.configFile).problem, undefined);
  writeBoardSettingsState(fx.configFile, { version: 4, settings: SETTINGS, problem: 'stale' });
  assert.equal(await syncMachineSettings(deps), 'current');
  assert.equal(readBoardSettingsState(fx.configFile).problem, undefined);
});

test('a dry run and a server without the feature write nothing', async (context) => {
  const fx = fixture(context);
  const backend = fakeBackend([]);
  backend.boardSettings.held = { version: 2, document: { version: 2, ...SETTINGS } };
  const deps = { backend, machine: 'here', configFile: fx.configFile, log: (line: string) => fx.logs.push(line) };
  assert.equal(await syncMachineSettings({ ...deps, dryRun: true }), 'applied');
  assert.deepEqual(readdirSync(fx.dir), []);
  assert.deepEqual(fx.logs, ['DRY apply settings v2']);
  backend.boardSettings.supported = false;
  assert.equal(await syncMachineSettings(deps), 'unsupported');
  assert.deepEqual(readdirSync(fx.dir), []);
});

test('an unreachable board throws, for the caller to log; the cache stays', async (context) => {
  const fx = fixture(context);
  writeBoardSettingsState(fx.configFile, { version: 2, settings: SETTINGS });
  const backend = fakeBackend([]);
  backend.boardSettings.failure = new BackendError('offline', 0, true);
  await assert.rejects(
    syncMachineSettings({ backend, machine: 'here', configFile: fx.configFile, log: () => undefined }),
    /offline/,
  );
  assert.equal(readBoardSettingsState(fx.configFile).version, 2);
  assert.match(readFileSync(settingsCacheOf(fx.configFile), 'utf8'), /"version": 2/);
});

test('the catalogue says what was applied and why a newer version was not, as one clean line', () => {
  assert.deepEqual(catalogSettingsOf({ version: 3, settings: SETTINGS }), { applied: 3 });
  assert.deepEqual(catalogSettingsOf({ version: null, settings: SETTINGS, problem: 'a\nb  c' }), {
    applied: null,
    error: 'a b c',
  });
});
