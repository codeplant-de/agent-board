import {
  deriveKeys,
  generateDataKey,
  machineSettingsBinding,
  machineSettingsJson,
  openMachineSettings,
  sealChecked,
  type Keys,
  type MachineCatalog,
  type MachineDir,
  type MachineSettings,
} from '@agent-board/shared';
import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealerFor } from '../../../lib/contexts';
import { sealMachineSettingsInput } from '../../../lib/sealing';
import { openBoardMachineSettings, openerFor } from '../../../lib/opening';
import { MachineSettingsPage } from './MachineSettingsPage';

const keys = vi.hoisted(() => ({ current: null as unknown }));
const wire = vi.hoisted(() => ({ current: null as unknown }));
const world = vi.hoisted(() => ({
  clientVersion: '0.38.0' as string | null,
  dirs: null as unknown,
  catalog: null as unknown,
  catalogUpdatedAt: undefined as string | undefined,
  revokedAt: null as string | null,
}));
const saved = vi.hoisted(() => ({ calls: [] as unknown[], failWith: undefined as unknown }));

vi.mock('../../../lib/trpc', () => ({
  POLL_MS: 5000,
  errorMessage: String,
  useTRPC: () => ({
    machines: {
      list: {
        queryOptions: () => ({
          queryKey: ['machines', 'list'],
          queryFn: async () => [
            {
              name: 'laptop',
              shown: 'laptop',
              createdAt: '2026-01-01T00:00:00.000Z',
              lastSeenAt: null,
              revokedAt: world.revokedAt,
              clientVersion: world.clientVersion,
              clientStatus: 'current',
              dirs: world.dirs,
            },
          ],
        }),
      },
      catalogs: {
        queryOptions: () => ({
          queryKey: ['machines', 'catalogs'],
          queryFn: async () => [
            {
              name: 'laptop',
              catalog: world.catalog,
              ...(world.catalogUpdatedAt === undefined ? {} : { updatedAt: world.catalogUpdatedAt }),
            },
          ],
        }),
      },
      settings: {
        get: {
          queryOptions: (input: { machine: string }) => ({
            queryKey: ['machines', 'settings', 'get', input.machine],
            queryFn: async () => openBoardMachineSettings(keys.current as Keys, input.machine, wire.current as never),
          }),
        },
        set: {
          mutationOptions: () => ({
            mutationKey: ['machines', 'settings', 'set'],
            mutationFn: async (variables: {
              machine: string;
              settings: MachineSettings;
              expectedVersion: number;
              firstVersion?: number;
            }) => {
              const sealed = await sealMachineSettingsInput(
                keys.current as Keys,
                variables.machine,
                variables.settings,
                variables.expectedVersion,
                variables.firstVersion,
              );
              saved.calls.push(sealed);
              if (saved.failWith !== undefined) throw saved.failWith;
              return null;
            },
          }),
        },
      },
    },
  }),
}));

const SETTINGS: MachineSettings = {
  lanes: { general: { slots: 3, default: true }, reviews: { slots: 2 } },
  pauseAfterMinutes: 5,
  inactivityMinutes: 15,
  maxRunHours: 6,
  labels: {},
};

const DIRS: MachineDir[] = [
  { path: '/work/app', default: true },
  { path: '/work/reviews', lane: 'reviews' },
];

const conflict = () =>
  new TRPCClientError('conflict', {
    result: { error: { data: { code: 'CONFLICT' } } },
  } as never) as TRPCClientError<never>;

function renderPage(name = 'laptop') {
  render(
    <MantineProvider>
      <ModalsProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter initialEntries={[`/settings/machines/${name}`]}>
            <Routes>
              <Route path="/settings/machines/:name" element={<MachineSettingsPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </ModalsProvider>
    </MantineProvider>,
  );
}

async function store(version: number, settings: MachineSettings, extra: Record<string, unknown> = {}) {
  const binding = machineSettingsBinding('laptop', version);
  const body = JSON.stringify({ ...JSON.parse(machineSettingsJson({ ...settings, version })), ...extra });
  wire.current = {
    version,
    document: await sealChecked(sealerFor(keys.current as Keys), binding, body, 'the machine settings'),
    updatedAt: '2026-02-01T10:00:00.000Z',
  };
}

async function openSaved(input: { document: string; version: number }) {
  return openMachineSettings(openerFor(keys.current as Keys), 'laptop', input.version, input.document);
}

const lastSave = () =>
  saved.calls.at(-1) as { document: string; version: number; expectedVersion: number; machine: string };

beforeAll(async () => {
  keys.current = await deriveKeys(generateDataKey(), 'jascha');
});

beforeEach(() => {
  wire.current = null;
  world.clientVersion = '0.38.0';
  world.dirs = DIRS;
  world.catalog = null;
  world.catalogUpdatedAt = undefined;
  world.revokedAt = null;
  saved.calls = [];
  saved.failWith = undefined;
});

describe('MachineSettingsPage', () => {
  it('shows the defaults with no document and saves a first version 1', async () => {
    world.dirs = [{ path: '/work/app', default: true }];
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/The board holds no settings for this machine yet/)).toBeInTheDocument();
    expect(screen.getByLabelText('Name of lane 1')).toHaveValue('general');
    expect(screen.getByLabelText('Slots of lane 1')).toHaveValue('3');
    expect(screen.getByLabelText(/Pause after/)).toHaveValue('5');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(screen.getByLabelText(/Maximum run time/));
    await user.type(screen.getByLabelText(/Maximum run time/), '8');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(lastSave()).toMatchObject({ machine: 'laptop', version: 1, expectedVersion: 0 });
    const opened = await openSaved(lastSave());
    expect(opened).toMatchObject({ document: { version: 1, maxRunHours: 8 } });
  });

  it('shows the registry text and limits of a field', async () => {
    await store(1, SETTINGS);
    renderPage();
    expect(await screen.findByText(/stopped after this long, however busy/)).toBeInTheDocument();
    expect(screen.getAllByText(/Default: 6 hours/).length).toBeGreaterThan(0);
  });

  it('edits lanes, usage limits and a label and seals the next version under its binding', async () => {
    const user = userEvent.setup();
    await store(4, SETTINGS);
    renderPage();
    await user.clear(await screen.findByLabelText('Slots of lane 2'));
    await user.type(screen.getByLabelText('Slots of lane 2'), '4');
    await user.click(screen.getByLabelText('Lane 2 is the default'));
    await user.click(screen.getByLabelText(/Hold tasks back/));
    await user.type(screen.getByLabelText(/5-hour limit/), '80');
    await user.type(screen.getByLabelText('Label of /work/app'), 'App');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(lastSave()).toMatchObject({ version: 5, expectedVersion: 4 });
    const opened = await openSaved(lastSave());
    expect(opened).toEqual({
      ignored: [],
      document: {
        version: 5,
        lanes: { general: { slots: 3 }, reviews: { slots: 4, default: true } },
        pauseAfterMinutes: 5,
        inactivityMinutes: 15,
        maxRunHours: 6,
        usageLimits: { fiveHour: 80, priority: 'urgent' },
        labels: { '/work/app': 'App' },
      },
    });
  });

  it('adds and removes a lane, and has exactly one default', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Add lane' }));
    await user.type(screen.getByLabelText('Name of lane 3'), 'night');
    await user.click(screen.getByLabelText('Lane 3 is the default'));
    expect(screen.getByLabelText('Lane 1 is the default')).not.toBeChecked();
    expect(screen.getByLabelText('Lane 3 is the default')).toBeChecked();
    await user.click(screen.getByLabelText('Remove lane 3'));
    expect(screen.queryByLabelText('Name of lane 3')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Lane 1 is the default')).toBeChecked();
  });

  it('refuses a lane name, slots, percent and label that are out of their limits', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    await user.clear(await screen.findByLabelText('Slots of lane 1'));
    await user.type(screen.getByLabelText('Slots of lane 1'), '0');
    expect(await screen.findByText(/A whole number, at least 1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(screen.getByLabelText('Slots of lane 1'));
    await user.type(screen.getByLabelText('Slots of lane 1'), '2');
    await user.clear(screen.getByLabelText('Name of lane 2'));
    await user.type(screen.getByLabelText('Name of lane 2'), 'bad name');
    expect(await screen.findByText(/^Use /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(screen.getByLabelText('Name of lane 2'));
    await user.type(screen.getByLabelText('Name of lane 2'), 'general');
    expect(await screen.findByText('Another lane has this name')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Name of lane 2'));
    await user.type(screen.getByLabelText('Name of lane 2'), 'reviews');
    await user.click(screen.getByLabelText(/Hold tasks back/));
    await user.type(screen.getByLabelText(/7-day limit/), '101');
    expect(await screen.findByText(/A whole number, 1 to 100/)).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/7-day limit/));
    await user.type(screen.getByLabelText('Label of /work/app'), 'x'.repeat(65));
    expect(await screen.findByText(/^Use 1 to 64 characters/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('turns the hand-over on with its defaults, edits it and seals it, and removes it again', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    const toggle = await screen.findByLabelText(/Write a hand-over/);
    expect(toggle).not.toBeChecked();
    expect(screen.queryByLabelText(/Start after/)).not.toBeInTheDocument();
    await user.click(toggle);
    expect(screen.getByLabelText(/Start after/)).toHaveValue('50');
    expect(screen.getByLabelText(/Smallest context/)).toHaveValue('40000');
    await user.clear(screen.getByLabelText(/Start after/));
    await user.type(screen.getByLabelText(/Start after/), '55');
    expect(await screen.findByText('A whole number, 5 to 54')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(screen.getByLabelText(/Start after/));
    await user.type(screen.getByLabelText(/Start after/), '45');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(await openSaved(lastSave())).toMatchObject({
      document: { version: 2, handover: { afterMinutes: 45, minContextTokens: 40000 } },
    });
  });

  it('shows a saved hand-over and lets it be removed', async () => {
    const user = userEvent.setup();
    await store(2, { ...SETTINGS, handover: { afterMinutes: 30, minContextTokens: 0 } });
    renderPage();
    const toggle = await screen.findByLabelText(/Write a hand-over/);
    expect(toggle).toBeChecked();
    expect(screen.getByLabelText(/Start after/)).toHaveValue('30');
    expect(screen.getByLabelText(/Smallest context/)).toHaveValue('0');
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(JSON.stringify(await openSaved(lastSave()))).not.toContain('handover');
  });

  it('lets usage limits be removed entirely', async () => {
    const user = userEvent.setup();
    await store(2, { ...SETTINGS, usageLimits: { fiveHour: 50, priority: 'high' } });
    renderPage();
    const toggle = await screen.findByLabelText(/Hold tasks back/);
    expect(toggle).toBeChecked();
    expect(screen.getByLabelText(/5-hour limit/)).toHaveValue('50');
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    const opened = await openSaved(lastSave());
    expect(opened).toMatchObject({ document: { version: 3 } });
    expect(JSON.stringify(opened)).not.toContain('usageLimits');
  });

  it('marks a label for a path the machine no longer lists as stale and removes it', async () => {
    const user = userEvent.setup();
    await store(1, { ...SETTINGS, labels: { '/work/app': 'App', '/old/path': 'Old' } });
    renderPage();
    expect(await screen.findByText('not listed')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Remove the label of /old/path'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(await openSaved(lastSave())).toMatchObject({ document: { labels: { '/work/app': 'App' } } });
  });

  it('keeps the edits and reloads the board on a lost race', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    await user.clear(await screen.findByLabelText(/Maximum run time/));
    await user.type(screen.getByLabelText(/Maximum run time/), '9');
    await store(2, { ...SETTINGS, pauseAfterMinutes: 7 });
    saved.failWith = conflict();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/The settings changed on another device \(now version 2\)/)).toBeInTheDocument();
    expect(screen.getByText(/Changed there: pause after/)).toBeInTheDocument();
    expect(screen.getByText(/Your edits are kept: maximum run time/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Maximum run time/)).toHaveValue('9');
    expect(screen.getByLabelText(/Pause after/)).toHaveValue('7');
    saved.failWith = undefined;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(2));
    expect(lastSave()).toMatchObject({ version: 3, expectedVersion: 2 });
    expect(await openSaved(lastSave())).toMatchObject({ document: { pauseAfterMinutes: 7, maxRunHours: 9 } });
  });

  it('shows an unreadable document with its reason and replaces it only after a confirm', async () => {
    world.dirs = [{ path: '/work/app', default: true }];
    const user = userEvent.setup();
    wire.current = { version: 3, document: 'not an envelope', updatedAt: '2026-02-01T10:00:00.000Z' };
    renderPage();
    expect(await screen.findByText('Unreadable settings')).toBeInTheDocument();
    expect(screen.getByText(/it does not open under machine laptop, version 3/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Replace with these settings' }));
    expect(saved.calls).toHaveLength(0);
    expect(await screen.findByText(/This replaces the board's copy/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(lastSave()).toMatchObject({ version: 4, expectedVersion: 3 });
  });

  it('is read-only over a document with keys this browser does not know', async () => {
    await store(2, SETTINGS, { futureSetting: 1 });
    renderPage();
    expect(await screen.findByText('Read-only')).toBeInTheDocument();
    expect(screen.getByText(/futureSetting/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Maximum run time/)).toBeDisabled();
  });

  it('says what the machine reported of the settings', async () => {
    await store(3, SETTINGS);
    world.catalogUpdatedAt = new Date().toISOString();
    world.catalog = { models: [], skills: [], dirs: {}, settings: { applied: 3 } } satisfies MachineCatalog;
    renderPage();
    expect(await screen.findByText('Applied v3')).toBeInTheDocument();
    expect(screen.getByText(/The machine reported/)).toBeInTheDocument();
  });

  it('says a saved version waits for the machine', async () => {
    await store(4, SETTINGS);
    world.catalog = { models: [], skills: [], dirs: {}, settings: { applied: 3 } } satisfies MachineCatalog;
    renderPage();
    expect(await screen.findByText('Saved v4, waiting for the machine')).toBeInTheDocument();
  });

  it('says why the machine could not apply the version', async () => {
    await store(4, SETTINGS);
    world.catalog = {
      models: [],
      skills: [],
      dirs: {},
      settings: { applied: 3, error: 'lanes.x.slots must be a positive integer' },
    } satisfies MachineCatalog;
    renderPage();
    expect(
      await screen.findByText('The machine could not apply v4: lanes.x.slots must be a positive integer'),
    ).toBeInTheDocument();
  });

  it('says the status is unknown without a catalogue', async () => {
    await store(4, SETTINGS);
    renderPage();
    expect(await screen.findByText(/Unknown: the machine has not reported/)).toBeInTheDocument();
  });

  it('shows what stays on the machine with the commands that change it', async () => {
    world.catalog = {
      models: [],
      skills: [],
      dirs: {},
      autoUpdate: 'never',
      agents: {
        version: null,
        hashes: { reviewer: 'a'.repeat(64), broken: 'b'.repeat(64) },
        replaced: [],
        errors: { broken: 'no tools' },
      },
    } satisfies MachineCatalog;
    renderPage();
    expect(await screen.findByText('On this machine')).toBeInTheDocument();
    expect(screen.getByText('never')).toBeInTheDocument();
    expect(screen.getByText('lane reviews')).toBeInTheDocument();
    expect(screen.getByText(/unusable: no tools/)).toBeInTheDocument();
    expect(screen.getByText(/board config set autoUpdate/)).toBeInTheDocument();
    expect(screen.getByText(/board dirs set lane/)).toBeInTheDocument();
  });

  it('warns before deleting a lane that a directory names', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    await user.click(await screen.findByLabelText('Remove lane 2'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/\/work\/reviews/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Keep it' }));
    expect(screen.getByLabelText('Name of lane 2')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Remove lane 2'));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete lane' }));
    await waitFor(() => expect(screen.queryByLabelText('Name of lane 2')).not.toBeInTheDocument());
  });

  it('deletes a lane no directory names without asking', async () => {
    const user = userEvent.setup();
    await store(1, { ...SETTINGS, lanes: { ...SETTINGS.lanes, night: { slots: 1 } } });
    renderPage();
    await user.click(await screen.findByLabelText('Remove lane 3'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Name of lane 3')).not.toBeInTheDocument();
  });

  it('tells a machine with an old CLI to update and still lets the settings be edited', async () => {
    world.clientVersion = '0.37.0';
    renderPage();
    expect(await screen.findByText(/Update the CLI to use board settings/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Maximum run time/)).toBeEnabled();
  });

  it('shows no notice for a current CLI', async () => {
    renderPage();
    await screen.findByLabelText(/Maximum run time/);
    expect(screen.queryByText(/Update the CLI to use board settings/)).not.toBeInTheDocument();
  });

  it('refuses a machine name in the URL that is not a name, without asking the board', async () => {
    renderPage('a b');
    expect(await screen.findByText('Not a machine name')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Maximum run time/)).not.toBeInTheDocument();
  });

  it('says so when the board has no such machine', async () => {
    renderPage('desk');
    expect(await screen.findByText(/The board has no machine named desk/)).toBeInTheDocument();
  });

  it('seals a first save above the version the machine applied when the board has no document', async () => {
    world.dirs = [{ path: '/work/app', default: true }];
    const user = userEvent.setup();
    world.catalog = { models: [], skills: [], dirs: {}, settings: { applied: 4 } } satisfies MachineCatalog;
    renderPage();
    expect(
      await screen.findByText(/creates version 5 instead, above the version 4 the machine applies/),
    ).toBeInTheDocument();
    await user.clear(await screen.findByLabelText(/Maximum run time/));
    await user.type(screen.getByLabelText(/Maximum run time/), '8');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(lastSave()).toMatchObject({ version: 5, expectedVersion: 0 });
    expect(await openSaved(lastSave())).toMatchObject({ document: { version: 5, maxRunHours: 8 } });
  });

  it('replaces an unreadable document above the version the board holds', async () => {
    world.dirs = [{ path: '/work/app', default: true }];
    const user = userEvent.setup();
    wire.current = { version: 3, document: 'not an envelope', updatedAt: '2026-02-01T10:00:00.000Z' };
    world.catalog = { models: [], skills: [], dirs: {}, settings: { applied: 3 } } satisfies MachineCatalog;
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Replace with these settings' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
    expect(lastSave()).toMatchObject({ version: 4, expectedVersion: 3 });
  });

  it('asks before saving settings that lost a lane a directory names, after a rename', async () => {
    const user = userEvent.setup();
    await store(1, SETTINGS);
    renderPage();
    await user.clear(await screen.findByLabelText('Name of lane 2'));
    await user.type(screen.getByLabelText('Name of lane 2'), 'checks');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/\/work\/reviews \(reviews\)/)).toBeInTheDocument();
    expect(saved.calls).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(saved.calls).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved.calls).toHaveLength(1));
  });

  it('shows a revoked machine read-only with no save', async () => {
    world.revokedAt = '2026-02-01T00:00:00.000Z';
    await store(1, SETTINGS);
    renderPage();
    expect(await screen.findByText(/token is revoked/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(await screen.findByLabelText(/Maximum run time/)).toBeDisabled();
  });
});
