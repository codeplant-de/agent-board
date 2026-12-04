import { machineSettingsBinding, openMachineSettings, sealMachineSettings } from '@agent-board/shared';
import type { MachineSettingsDocument } from '@agent-board/shared';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { machines, machineSettings } from './db/schema';
import { buildServer } from './server';
import { Changes } from './services/changes';
import type { MachineAnswer } from './test/client';
import { caller, testConfig, useTestDb } from './test/helpers';
import { sealed, sealerFor } from './test/sealed';

const { db, admin } = useTestDb();

const settings = (version: number, overrides: Partial<MachineSettingsDocument> = {}): MachineSettingsDocument => ({
  version,
  lanes: { general: { slots: 3, default: true }, reviews: { slots: 2 } },
  pauseAfterMinutes: 5,
  inactivityMinutes: 15,
  maxRunHours: 6,
  labels: { '/srv/secret-repo': 'Secret' },
  ...overrides,
});

/** What the browser or the CLI sends: the next version sealed for `machine` under its own binding. */
async function body(
  machine: string,
  version: number,
  overrides?: Partial<MachineSettingsDocument>,
  seal = sealed.seal,
) {
  return {
    document: await sealMachineSettings(seal, machine, settings(version, overrides)),
    version,
    expectedVersion: version - 1,
  };
}

let changes: Changes;
let app: Awaited<ReturnType<typeof buildServer>>;
beforeEach(async () => {
  changes = new Changes(20);
  app = await buildServer(testConfig, db, { changes });
});

/** A machine API caller for a freshly issued token of `name`, of `username`'s board. */
async function machine(name: string, username = 'jascha') {
  const { token } = await caller(db, username).machines.issue({ name });
  return async (command: string, payload: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machine/${command}`,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
  };
}

const result = (answer: { json: MachineAnswer['json'] }): unknown => (answer.json as { result?: unknown }).result;

describe('the machine API: get-settings and set-settings', () => {
  it("stores the machine's sealed document, names its version in the version answer, and serves it back", async () => {
    const laptop = await machine('laptop');
    expect(result(await laptop('version'))).toMatchObject({
      settingsVersion: null,
      features: expect.arrayContaining(['machine.settings']),
    });
    expect(result(await laptop('get-settings'))).toBeNull();

    const sent = await body('laptop', 1);
    expect(await laptop('set-settings', { body: sent })).toEqual({ status: 200, json: { result: null } });
    expect(result(await laptop('version'))).toMatchObject({ settingsVersion: 1 });
    const served = result(await laptop('get-settings')) as { version: number; document: string };
    expect(served).toEqual({ version: 1, document: sent.document });
    expect(await openMachineSettings(sealed.open, 'laptop', 1, served.document)).toEqual({
      document: settings(1),
      ignored: [],
    });
    const [row] = await admin.select().from(machineSettings);
    expect(row).toMatchObject({ owner: 'jascha', machine: 'laptop', version: 1 });
    expect(JSON.stringify(row)).not.toContain('secret-repo');
  });

  it("is scoped to the token's own machine: another machine's settings are neither read nor written", async () => {
    const laptop = await machine('laptop');
    const desktop = await machine('desktop');
    await laptop('set-settings', { body: await body('laptop', 1) });
    expect(result(await desktop('get-settings'))).toBeNull();
    expect(result(await desktop('version'))).toMatchObject({ settingsVersion: null });

    // A name in the request changes nothing: there is no such argument, and a machine key in the body is refused.
    const named = await desktop('set-settings', { machine: 'laptop', body: await body('laptop', 1) });
    expect(named.status).toBe(200);
    const rows = await admin.select().from(machineSettings).orderBy(machineSettings.machine);
    expect(rows.map(({ machine: name }) => name)).toEqual(['desktop', 'laptop']);
    // What the desktop stored for itself is sealed for the laptop, so nothing opens it as the desktop's: a hostile server cannot move a document.
    const forDesktop = result(await desktop('get-settings')) as { version: number; document: string };
    expect(await openMachineSettings(sealed.open, 'desktop', 1, forDesktop.document)).toMatchObject({
      problem: expect.stringMatching(/does not open under machine desktop/) as unknown,
    });
    expect((await desktop('set-settings', { body: await body('desktop', 1), machine: 'laptop' })).status).toBe(409);
    expect(result(await laptop('get-settings'))).toMatchObject({ version: 1 });
    const [theirs] = await admin.select().from(machineSettings).where(eq(machineSettings.machine, 'laptop'));
    expect(await openMachineSettings(sealed.open, 'laptop', 1, theirs!.document)).toEqual({
      document: settings(1),
      ignored: [],
    });
  });

  it('is compare-and-set: a save against a version that moved on is a 409, and the stored one stays', async () => {
    const laptop = await machine('laptop');
    await laptop('set-settings', { body: await body('laptop', 1) });
    const second = await body('laptop', 2, { maxRunHours: 8 });
    expect((await laptop('set-settings', { body: second })).status).toBe(200);
    const late = await laptop('set-settings', { body: await body('laptop', 2, { maxRunHours: 9 }) });
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.json)).toMatch(/holds version 2 of the settings of laptop, not 1/);
    expect((await laptop('set-settings', { body: await body('laptop', 1) })).status).toBe(409);
    expect(result(await laptop('get-settings'))).toEqual({ version: 2, document: second.document });
  });

  it('takes any version from 1 for a first save, so a machine whose document was lost can save its copy again', async () => {
    const laptop = await machine('laptop');
    const sent = await body('laptop', 6);
    expect((await laptop('set-settings', { body: { ...sent, expectedVersion: 0 } })).status).toBe(200);
    expect(result(await laptop('version'))).toMatchObject({ settingsVersion: 6 });
    expect((await laptop('set-settings', { body: { ...(await body('laptop', 9)), expectedVersion: 6 } })).status).toBe(
      400,
    );
  });

  it('refuses a version that is not expectedVersion + 1, a plain document and unknown keys', async () => {
    const laptop = await machine('laptop');
    const sealedDoc = (await body('laptop', 1)).document;
    for (const bad of [
      { document: sealedDoc, version: 3, expectedVersion: 1 },
      { document: sealedDoc, version: 1, expectedVersion: -1 },
      { document: JSON.stringify(settings(1)), version: 1, expectedVersion: 0 },
      { document: sealedDoc, version: 1, expectedVersion: 0, lanes: {} },
    ])
      expect((await laptop('set-settings', { body: bad })).status).toBe(400);
    expect(await admin.select().from(machineSettings)).toEqual([]);
  });

  it('keeps each user to their own machines, and tells the listeners so the machine applies a save at once', async () => {
    const mine = await machine('laptop');
    const theirs = await machine('laptop', 'other');
    await mine('set-settings', { body: await body('laptop', 1) });
    expect(result(await theirs('get-settings'))).toBeNull();
    let told = 0;
    changes.subscribe('jascha', () => told++);
    await mine('set-settings', { body: await body('laptop', 2) });
    await theirs('set-settings', { body: await body('laptop', 1, {}, sealerFor('other').seal) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(told).toBeGreaterThan(0);
    expect((await admin.select().from(machineSettings)).map(({ owner }) => owner).sort()).toEqual(['jascha', 'other']);
  });

  it('go with the machine row when it is deleted', async () => {
    const laptop = await machine('laptop');
    await laptop('set-settings', { body: await body('laptop', 1) });
    await admin.delete(machines).where(eq(machines.name, 'laptop'));
    expect(await admin.select().from(machineSettings)).toEqual([]);
  });

  it('survives a new token for the same machine', async () => {
    const first = await machine('laptop');
    await first('set-settings', { body: await body('laptop', 1) });
    const second = await machine('laptop');
    expect(result(await second('version'))).toMatchObject({ settingsVersion: 1 });
  });
});

describe('the browser: machines.settings.get and machines.settings.set', () => {
  it('is null before the first save, then serves the sealed document with its version and time, for any of the machines', async () => {
    await machine('laptop');
    await machine('desktop');
    expect(await caller(db).machines.settings.get({ machine: 'laptop' })).toBeNull();
    const before = Date.now();
    const sent = await body('laptop', 1);
    await caller(db).machines.settings.set({ machine: 'laptop', ...sent });
    const read = await caller(db).machines.settings.get({ machine: 'laptop' });
    expect(read).toMatchObject({ version: 1, document: sent.document });
    expect(read?.updatedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(await openMachineSettings(sealed.open, 'laptop', 1, read?.document ?? '')).toEqual({
      document: settings(1),
      ignored: [],
    });
    expect(await caller(db).machines.settings.get({ machine: 'desktop' })).toBeNull();
    expect(await caller(db, 'other').machines.settings.get({ machine: 'laptop' })).toBeNull();
  });

  it('is compare-and-set: a lost race is a CONFLICT, and so is a first version over a stored one', async () => {
    await machine('laptop');
    const api = caller(db);
    await api.machines.settings.set({ machine: 'laptop', ...(await body('laptop', 1)) });
    const second = await body('laptop', 2);
    await api.machines.settings.set({ machine: 'laptop', ...second });
    await expect(
      api.machines.settings.set({ machine: 'laptop', ...(await body('laptop', 2, { maxRunHours: 1 })) }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/holds version 2 of the settings of laptop, not 1/) as unknown,
    });
    await expect(api.machines.settings.set({ machine: 'laptop', ...(await body('laptop', 1)) })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await api.machines.settings.get({ machine: 'laptop' })).toMatchObject({
      version: 2,
      document: second.document,
    });
  });

  it('refuses a machine the user does not have, a bad name, a bad version and a plain document', async () => {
    await machine('laptop');
    const api = caller(db);
    await expect(api.machines.settings.set({ machine: 'nobody', ...(await body('nobody', 1)) })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await machine('laptop', 'other');
    await expect(
      caller(db, 'other').machines.settings.set({ machine: 'desktop', ...(await body('desktop', 1)) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const sent = await body('laptop', 1);
    await expect(api.machines.settings.set({ machine: 'bad name', ...sent })).rejects.toBeTruthy();
    await expect(
      api.machines.settings.set({ machine: 'laptop', ...sent, version: 3, expectedVersion: 1 }),
    ).rejects.toBeTruthy();
    await expect(
      api.machines.settings.set({ machine: 'laptop', ...sent, document: JSON.stringify(settings(1)) }),
    ).rejects.toBeTruthy();
    expect(await admin.select().from(machineSettings)).toEqual([]);
  });

  it('tells the listeners, so the machine applies a save from the browser at once', async () => {
    await machine('laptop');
    const told: string[] = [];
    const api = caller(db, 'jascha', changes);
    changes.subscribe('jascha', () => told.push('change'));
    await api.machines.settings.set({ machine: 'laptop', ...(await body('laptop', 1)) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(told.length).toBeGreaterThan(0);
  });
});

describe('the table', () => {
  it('refuses plain text, a version below 1 and a machine that does not exist', async () => {
    await machine('laptop');
    const sql1 = (document: string, version: number, name = 'laptop') =>
      admin.execute(
        sql`insert into machine_settings (owner, machine, version, document) values ('jascha', ${name}, ${version}, ${document})`,
      );
    const envelope = (await body('laptop', 1)).document;
    await expect(sql1('{"version":1}', 1)).rejects.toThrow();
    await expect(sql1(envelope, 0)).rejects.toThrow();
    await expect(sql1(envelope, 1, 'nobody')).rejects.toThrow();
    await sql1(envelope, 1);
    expect(machineSettingsBinding('laptop', 1).field).toBe('machine.settings');
  });
});
