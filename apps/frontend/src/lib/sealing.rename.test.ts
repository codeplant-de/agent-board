import { deriveKeys, open, openFields, textBeforeRename, type RowRef } from '@agent-board/shared';
import { describe, expect, it } from 'vitest';
import { openerFor } from './opening';
import { InputError, sealRename, type RenameTarget } from './sealing';

const keys = await deriveKeys(
  Uint8Array.from({ length: 32 }, (_, i) => i),
  'alice',
  { index: true },
);

const target = (overrides: Partial<RenameTarget> = {}): RenameTarget => ({
  id: 'task0001',
  title: 'Old title',
  titleBy: 'user',
  input: 'Find out why X is slow\nmore',
  createdBy: 'user',
  scheduleId: null,
  agent: null,
  unreadable: [],
  ...overrides,
});

const row: RowRef = { kind: 'task', id: 'task0001', createdBy: 'user', scheduleId: null, forkOf: null };
const titleOf = async (wire: { title: string }, ref: RowRef = row) =>
  (await openFields(openerFor(keys), ref, { title: wire.title, input: wire.title })).title;

describe('sealRename', () => {
  it('keeps an agent’s title in a note that says so', async () => {
    const sealed = await sealRename(keys, { target: target({ titleBy: 'agent' }), title: 'Mine' });
    const text = await open(keys, 'note.body', 'note:task0001:user:event', sealed.note.body);
    expect(text).toBe('Title before renaming, written by the agent\n\nOld title');
  });

  it('seals the new title under the task’s row as the user’s, and the old one as a note', async () => {
    const sealed = await sealRename(keys, { target: target(), title: ' New title ' });
    expect(sealed).toMatchObject({ id: 'task0001', titleSet: true });
    expect(await titleOf(sealed)).toBe('New title');
    expect(await titleOf(sealed, { ...row, id: 'task0002' })).toBe('(cannot decrypt this title)');
    expect(sealed.note.body).toMatch(/^abe1\./);
    expect(textBeforeRename('Old title')).toBe('Title before renaming\n\nOld title');
  });

  it('an empty title hands the naming back to the agent: the first line of the prompt is the stored title', async () => {
    const sealed = await sealRename(keys, { target: target(), title: '  ' });
    expect(sealed.titleSet).toBe(false);
    expect(await titleOf(sealed)).toBe('Find out why X is slow');
  });

  it('seals a card of a schedule under the schedule, and refuses to hand it back to the agent', async () => {
    const occurrence = target({ scheduleId: 'sched001' });
    const sealed = await sealRename(keys, { target: occurrence, title: 'Today' });
    expect(await titleOf(sealed, { ...row, scheduleId: 'sched001' })).toBe('Today');
    await expect(sealRename(keys, { target: occurrence, title: '' })).rejects.toThrow(/keeps the title you give it/);
  });

  it('refuses a title that cannot be read, since it could not be kept, and a prompt that cannot become one', async () => {
    await expect(sealRename(keys, { target: target({ unreadable: ['title'] }), title: 'a' })).rejects.toThrow(
      InputError,
    );
    await expect(sealRename(keys, { target: target({ unreadable: ['input'] }), title: '' })).rejects.toThrow(
      /first line/,
    );
    await expect(sealRename(keys, { target: target({ unreadable: ['input'] }), title: 'fine' })).resolves.toBeDefined();
  });
});
