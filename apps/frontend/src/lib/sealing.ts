import {
  AGENT_NAME_RULE,
  ContractError,
  defaultTitle,
  isAgentName,
  newTaskId,
  previousText,
  QuestionError,
  sealAnswers,
  sealFields,
  sealIcon,
  sealInput,
  sealLinkRules,
  sealMachineSettings,
  type MachineSettings,
  sealNote,
  sealTitle,
  sealWorkdir,
  textBeforeEdit,
  textBeforeRename,
  type Answer,
  type Effort,
  type Keys,
  type LinkRule,
  type Priority,
  type Question,
  type RowRef,
  type Status,
  type Polish,
  type TaskCreator,
  type TitleSource,
  type UnreadableField,
} from '@agent-board/shared';
import { sealerFor } from './contexts';
import type { RouterInputs } from './wire';

export class InputError extends Error {}

type CreateInput = RouterInputs['tasks']['create'];
type NoteInput = RouterInputs['tasks']['reply']['message'];

export interface NewTask {
  title?: string;
  input: string;
  priority?: Priority;
  /** An alias or full name; absent is claude's default. */
  model?: string;
  /** An effort level; absent is claude's default. */
  effort?: Effort;
  /** The lane of the machine that runs it; absent is the machine's default lane. */
  lane?: string;
  /** The agent may move the task, or each occurrence of a repeat, to Done itself; absent is off. */
  autoDone?: boolean;
  when?: CreateInput['when'];
  parentId?: string;
  /** The machine and directory it runs in (every occurrence of a repeat), instead of the default directory of whichever machine takes it. */
  place?: { machine: string; workdir: string };
  /** The agent of the machine's config.json the task, or each occurrence of a repeat, runs as; absent runs it by its creator's rules. */
  agent?: string;
  icon?: string;
}

/** What the shared sealing refuses (a text past the board's limit, answers that do not fit) is something to tell the user. */
async function checked<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ContractError || error instanceof QuestionError) throw new InputError(error.message);
    throw error;
  }
}

const isRepeat = (when: CreateInput['when']): boolean =>
  typeof when === 'object' && ('every' in when || 'cron' in when || 'after' in when);

export async function sealNewTask(keys: Keys, task: NewTask): Promise<CreateInput> {
  const input = task.input.trim();
  if (input === '') throw new InputError('Write a prompt first');
  const typed = (task.title ?? '').trim();
  const title = typed || defaultTitle(input);
  // The id is the task's, or the schedule's for a repeat (its occurrences are the server's): the fields are bound to it.
  const id = newTaskId();
  const agent = task.agent ?? null;
  const row: RowRef = isRepeat(task.when)
    ? { kind: 'schedule', id, agent }
    : { kind: 'task', id, createdBy: 'user', scheduleId: null, agent, forkOf: null };
  const workdir = task.place?.workdir;
  const sealed = await checked(() => sealFields(sealerFor(keys), row, { title, input, workdir }));
  const { icon } = task;
  return {
    id,
    title: sealed.title,
    // A task without a title of the user's is named by its agent after its first turn; a repeat owns its title.
    ...(typed === '' && !isRepeat(task.when) ? { titleSet: false } : {}),
    input: sealed.input,
    ...(sealed.agent === undefined ? {} : { agent: sealed.agent }),
    ...(icon === undefined ? {} : { icon: await checked(() => sealIcon(sealerFor(keys), row, icon)) }),
    ...(task.priority === undefined ? {} : { priority: task.priority }),
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(task.effort === undefined ? {} : { effort: task.effort }),
    ...(task.lane === undefined ? {} : { lane: task.lane }),
    ...(task.autoDone === undefined ? {} : { autoDone: task.autoDone }),
    ...(task.when === undefined ? {} : { when: task.when }),
    ...(task.parentId === undefined ? {} : { parentId: task.parentId }),
    ...(task.place === undefined || sealed.workdir === undefined
      ? {}
      : { place: { machine: task.place.machine, workdir: sealed.workdir } }),
  };
}

export async function sealComment(keys: Keys, taskId: string, text: string): Promise<NoteInput> {
  return checked(() => sealNote(sealerFor(keys), { taskId, author: 'user', kind: 'comment' }, text));
}

export async function sealReply(keys: Keys, taskId: string, message: string): Promise<NoteInput> {
  const text = message.trim();
  if (text === '') throw new InputError('Write something first.');
  return sealComment(keys, taskId, text);
}

/**
 * The answers checked against `questions`, then sealed together with them, so that what the agent is told comes from the answer
 * alone. `questions` are exactly the ones the panel showed (opened from the question note on screen), never ones fetched again
 * at submit time, which the board could have changed in between.
 */
export async function sealAnswer(
  keys: Keys,
  options: { id: string; questionNoteId: string; questions: Question[]; answers: Answer[]; message: string },
): Promise<RouterInputs['tasks']['answer']> {
  const { id, questionNoteId, questions, message } = options;
  const text = message.trim();
  return {
    id,
    questionNoteId,
    answers: await checked(() => sealAnswers(sealerFor(keys), id, questions, options.answers)),
    message: await checked(() => sealNote(sealerFor(keys), { taskId: id, author: 'user', kind: 'answer' }, text)),
  };
}

/** What starting an agent's proposal needs of the proposal as the page shows it. */
export interface Proposal {
  id: string;
  status: Status;
  input: string;
  createdBy: TaskCreator;
  scheduleId: string | null;
  /** An agent's proposal never carries one; a proposal that does is not started here. */
  agent?: string | null;
  unreadable: UnreadableField[];
}

/**
 * A move starts a proposal only when an agent's task enters Todo from another column. One already in Todo was put there by the
 * board (a proposal never waits in Todo), so reordering it must not seal its prompt as the user's.
 */
export function startsProposal(task: Pick<Proposal, 'createdBy' | 'status'>, to: Status): boolean {
  return task.createdBy === 'agent' && task.status !== 'todo' && to === 'todo';
}

/**
 * Starting a proposal is the user's sealed act: its prompt, as the page showed it, sealed again for the creator "user", which is
 * the only thing a worker runs with the user's permissions. Throws when the prompt could not be read, since sealing the
 * placeholder would start something else.
 */
export async function sealStart(keys: Keys, proposal: Proposal): Promise<string> {
  if (proposal.createdBy !== 'agent') throw new InputError('Only a task an agent proposed is started this way.');
  if (proposal.agent)
    throw new InputError('This proposal names an agent, which a proposal never does, so it cannot be started here.');
  if (proposal.unreadable.includes('input'))
    throw new InputError('This proposal’s prompt cannot be read, so it cannot be started here.');
  const row: RowRef = {
    kind: 'task',
    id: proposal.id,
    createdBy: 'user',
    scheduleId: proposal.scheduleId,
    forkOf: null,
  };
  return checked(() => sealInput(sealerFor(keys), row, proposal.input));
}

/** What applying a polished prompt needs of the task it is for, as the page shows it. */
export interface PolishTarget {
  id: string;
  title: string;
  titleBy?: TitleSource;
  input: string;
  createdBy: TaskCreator;
  /** The agent the task runs as, null for none: its prompt is sealed under it too, so it must be stated. */
  agent: string | null;
  /** The task it was forked from, if it is a fork: its prompt is sealed under the link too. */
  forkOf?: string;
  unreadable: UnreadableField[];
}

/**
 * Applying a polished prompt is the user's sealed act: the polished title and prompt, sealed as the task's own and the user's, and
 * the old ones, sealed as a note of the user's. Throws when the old text could not be read, since it could not be kept.
 */
export async function sealApply(
  keys: Keys,
  options: { polishId: string; target: PolishTarget; rewrite: Pick<Polish, 'title' | 'prompt'> },
): Promise<RouterInputs['tasks']['applyPolish']> {
  const { polishId, target, rewrite } = options;
  if (target.createdBy !== 'user') throw new InputError('Only a task you created takes a polished prompt.');
  // The watches are only shown, so a list that does not open leaves the task readable.
  if (target.unreadable.some((field) => field !== 'watches'))
    throw new InputError('This task cannot be read, so what it says now could not be kept.');
  const row: RowRef = {
    kind: 'task',
    id: target.id,
    createdBy: 'user',
    scheduleId: null,
    agent: target.agent,
    forkOf: target.forkOf ?? null,
  };
  const seal = sealerFor(keys);
  return {
    id: target.id,
    polishId,
    title: await checked(() => sealTitle(seal, row, rewrite.title)),
    input: await checked(() => sealInput(seal, row, rewrite.prompt)),
    previous: await checked(() =>
      sealNote(seal, { taskId: target.id, author: 'user', kind: 'event' }, previousText(target)),
    ),
  };
}

/** The task whose settings change, as the page shows it: its directory is sealed under its own row. */
export interface ConfigureTarget {
  id: string;
  createdBy: TaskCreator;
  scheduleId: string | null;
  forkOf?: string;
}

/** The settings to change; absent leaves one alone. A null model or effort is claude's default, a null place is no directory and no machine. */
export interface Configuration {
  model?: string | null;
  effort?: Effort | null;
  /** A lane name, or null for the machine's default lane. */
  lane?: string | null;
  autoDone?: boolean;
  icon?: string | null;
  place?: { machine: string; workdir: string } | null;
}

/** A new directory is sealed as the user's under the row's own binding, the one the page opens it under; a schedule's occurrence is bound to both. */
export async function sealConfigure(
  keys: Keys,
  options: { task: ConfigureTarget } & Configuration,
): Promise<RouterInputs['tasks']['configure']> {
  const { task, model, effort, lane, autoDone, icon, place } = options;
  const row: RowRef = {
    kind: 'task',
    id: task.id,
    createdBy: task.createdBy,
    scheduleId: task.scheduleId,
    forkOf: task.forkOf ?? null,
  };
  return {
    id: task.id,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(lane === undefined ? {} : { lane }),
    ...(autoDone === undefined ? {} : { autoDone }),
    ...(icon === undefined
      ? {}
      : { icon: icon === null ? null : await checked(() => sealIcon(sealerFor(keys), row, icon)) }),
    ...(place === undefined
      ? {}
      : {
          place:
            place === null
              ? null
              : {
                  machine: place.machine,
                  workdir: await checked(() => sealWorkdir(sealerFor(keys), row, place.workdir)),
                },
        }),
  };
}

/** What forking a task needs of it as the page shows it. */
export interface ForkSource {
  id: string;
  status: Status;
  closed: boolean;
  createdBy: TaskCreator;
  machine: string | null;
  sessionId: string | null;
  workdir: string | null;
  /** The agent it runs as, which the fork keeps. */
  agent?: string | null;
  unreadable: UnreadableField[];
}

/** Whether the task page offers Fork: a task with a Claude session on a machine, that is not closed and not an agent's proposal. */
export function canFork(task: Pick<ForkSource, 'sessionId' | 'machine' | 'closed' | 'createdBy' | 'agent'>): boolean {
  return (
    task.sessionId !== null &&
    task.machine !== null &&
    !task.closed &&
    task.createdBy !== 'agent' &&
    !isAgentlessIntake(task)
  );
}

/** A task of the removed built-in intake that names no agent has no rules to run under, so nothing forks it. */
const isAgentlessIntake = (task: Pick<ForkSource, 'createdBy' | 'agent'>): boolean =>
  task.createdBy === 'intake' && (task.agent ?? null) === null;

/** Why a task cannot be forked, or undefined when it can: only a task with a Claude session on a machine that is not closed or an agent's proposal. */
export function forkProblem(task: ForkSource): string | undefined {
  if (task.createdBy === 'agent') return 'An agent proposed this task; start it first.';
  if (isAgentlessIntake(task))
    return 'The built-in intake that made this task was removed, and the task names no agent, so a fork would have no rules to run under.';
  if (task.closed) return 'A closed task cannot be forked.';
  if (task.sessionId === null || task.machine === null)
    return 'This task has no Claude session on a machine yet, so there is nothing to fork.';
  if (task.workdir === null || task.unreadable.some((field) => field === 'workdir' || field === 'agent'))
    return 'This task’s directory or agent cannot be read, and a fork takes over both.';
  return undefined;
}

/**
 * Forking is the user's sealed act: the instructions are sealed for the new task, its fork link and the parent's agent, and the
 * parent's directory for the new task. The board takes the machine and the model from the parent itself.
 */
export async function sealFork(
  keys: Keys,
  options: { parent: ForkSource; title: string; input: string },
): Promise<RouterInputs['tasks']['fork']> {
  const { parent } = options;
  const problem = forkProblem(parent);
  if (problem !== undefined || parent.workdir === null) throw new InputError(problem ?? 'This task has no directory.');
  const input = options.input.trim();
  if (input === '') throw new InputError('Write the instructions first');
  const typed = options.title.trim();
  const title = typed || defaultTitle(input);
  const id = newTaskId();
  const row: RowRef = {
    kind: 'task',
    id,
    createdBy: 'user',
    scheduleId: null,
    agent: parent.agent ?? null,
    forkOf: parent.id,
  };
  const sealed = await checked(() =>
    sealFields(sealerFor(keys), row, { title, input, workdir: parent.workdir ?? undefined }),
  );
  if (sealed.workdir === undefined) throw new InputError('The directory could not be sealed.');
  return {
    id,
    parentId: parent.id,
    title: sealed.title,
    ...(typed === '' ? { titleSet: false } : {}),
    input: sealed.input,
    workdir: sealed.workdir,
    ...(sealed.agent === undefined ? {} : { agent: sealed.agent }),
  };
}

/** The task whose prompt is edited, as the page shows it; a schedule's occurrence is edited through its schedule instead. */
export interface EditTarget {
  id: string;
  title: string;
  /** Whether the title is the user's own; false: it is the prompt's first line and the agent names the task. */
  titleSet: boolean;
  titleBy?: TitleSource;
  input: string;
  createdBy: TaskCreator;
  scheduleId: string | null;
  /** The agent the task runs as, null for none: its prompt is sealed under it too, so it must be stated. */
  agent: string | null;
  /** The task it was forked from, if it is a fork: its prompt is sealed under the link too. */
  forkOf?: string;
  unreadable: UnreadableField[];
}

function editedFields(title: string, input: string): { title: string; input: string } {
  const text = input.trim();
  if (text === '') throw new InputError('Write a prompt first');
  return { title: title.trim() || defaultTitle(text), input: text };
}

/**
 * Editing a task's prompt is the user's sealed act: the new title and prompt sealed under the task's row as the user's, and
 * the old ones as a note of the user's. Throws when the old text could not be read, since it could not be kept.
 */
export async function sealEdit(
  keys: Keys,
  options: { target: EditTarget; title: string; input: string },
): Promise<RouterInputs['tasks']['edit']> {
  const { target } = options;
  if (target.createdBy !== 'user') throw new InputError('Only a task you created has a prompt you can edit.');
  if (target.scheduleId !== null)
    throw new InputError('This card is the next run of a schedule; edit the prompt on the Schedules page.');
  if (target.unreadable.some((field) => field !== 'watches'))
    throw new InputError('This task cannot be read, so what it says now could not be kept.');
  const fields = editedFields(options.title, options.input);
  // An empty title, or the first line of an unnamed task left as it was, stays the agent's to write: the stored title is made from the new prompt.
  const typed = options.title.trim();
  const unnamed = typed === '' || (!target.titleSet && typed === target.title);
  const row: RowRef = {
    kind: 'task',
    id: target.id,
    createdBy: 'user',
    scheduleId: null,
    agent: target.agent,
    forkOf: target.forkOf ?? null,
  };
  const seal = sealerFor(keys);
  return {
    id: target.id,
    title: await checked(() => sealTitle(seal, row, unnamed ? defaultTitle(fields.input) : fields.title)),
    titleSet: !unnamed,
    input: await checked(() => sealInput(seal, row, fields.input)),
    previous: await checked(() =>
      sealNote(seal, { taskId: target.id, author: 'user', kind: 'event' }, textBeforeEdit(target)),
    ),
  };
}

/** The task that is renamed, as the page shows it: its title is sealed under its own row. */
export interface RenameTarget {
  id: string;
  /** The title the page shows; it stays in a note, which says when the agent wrote it. */
  title: string;
  titleBy: TitleSource;
  input: string;
  createdBy: TaskCreator;
  scheduleId: string | null;
  agent: string | null;
  forkOf?: string;
  unreadable: UnreadableField[];
}

/**
 * Renaming is the user's sealed act: the new title sealed under the task's row as the user's, and the old one as a note of the
 * user's. An empty title hands the naming back to the agent: the prompt's first line stands in until it writes one. Throws when
 * the old title could not be read, since it could not be kept.
 */
export async function sealRename(
  keys: Keys,
  options: { target: RenameTarget; title: string },
): Promise<RouterInputs['tasks']['rename']> {
  const { target } = options;
  if (target.unreadable.includes('title'))
    throw new InputError('This task’s title cannot be read, so what it says now could not be kept.');
  const typed = options.title.trim();
  if (typed === '' && target.scheduleId !== null)
    throw new InputError('A card of a schedule keeps the title you give it; the agent does not name it.');
  if (typed === '' && target.unreadable.includes('input'))
    throw new InputError('This task’s prompt cannot be read, so its first line could not become the title.');
  const row: RowRef = {
    kind: 'task',
    id: target.id,
    createdBy: target.createdBy,
    scheduleId: target.scheduleId,
    agent: target.agent,
    forkOf: target.forkOf ?? null,
  };
  const seal = sealerFor(keys);
  return {
    id: target.id,
    title: await checked(() => sealTitle(seal, row, typed === '' ? defaultTitle(target.input) : typed)),
    titleSet: typed !== '',
    note: await checked(() =>
      sealNote(
        seal,
        { taskId: target.id, author: 'user', kind: 'event' },
        textBeforeRename(target.title, target.titleBy),
      ),
    ),
  };
}

type ScheduleUpdateInput = RouterInputs['schedules']['update'];

/** The schedule's settings as the Edit schedule form holds them: everything the board stores clear is as `schedules.update` takes it. */
export type ScheduleUpdate = Omit<ScheduleUpdateInput, 'title' | 'input' | 'agent' | 'icon' | 'place'> & {
  title: string;
  input: string;
  /** The name of the agent of the machine's config.json; null for none. */
  agent: string | null;
  /** The machine and the directory on it; null for neither. */
  place: { machine: string; workdir: string } | null;
  /** The unreadable fields of the schedule as the page shows it: an edit would overwrite them unseen. */
  unreadable: UnreadableField[];
};

/**
 * Editing a schedule is the user's sealed act: the title, prompt, directory and agent sealed together under the schedule, since
 * the title and prompt are bound to the agent and must be sealed again whenever it changes. The pending card copies them.
 */
export async function sealScheduleUpdate(keys: Keys, update: ScheduleUpdate): Promise<ScheduleUpdateInput> {
  const { title, input, agent, place, unreadable, ...clear } = update;
  if (unreadable.length > 0) throw new InputError('This schedule cannot be read, so it is not edited here.');
  const fields = editedFields(title, input);
  const agentName = agent?.trim() ?? '';
  if (agentName !== '' && !isAgentName(agentName)) throw new InputError(`The agent name must be ${AGENT_NAME_RULE}.`);
  const row: RowRef = { kind: 'schedule', id: update.id, agent: agentName === '' ? null : agentName };
  const sealed = await checked(() => sealFields(sealerFor(keys), row, { ...fields, workdir: place?.workdir }));
  return {
    ...clear,
    title: sealed.title,
    input: sealed.input,
    ...(sealed.agent === undefined ? {} : { agent: sealed.agent }),
    place: place === null || sealed.workdir === undefined ? null : { machine: place.machine, workdir: sealed.workdir },
  };
}

export type LinkRulesInput = RouterInputs['links']['set'];

/** The next version of the link rules, sealed under its own version, for a save over `expectedVersion` (0: none saved yet). */
export async function sealLinks(keys: Keys, rules: LinkRule[], expectedVersion: number): Promise<LinkRulesInput> {
  const version = expectedVersion + 1;
  const document = await checked(() => sealLinkRules(sealerFor(keys), { version, rules }));
  return { document, version, expectedVersion };
}

export type MachineSettingsInput = RouterInputs['machines']['settings']['set'];

/**
 * The next version of a machine's settings, sealed under its own version, for a save over `expectedVersion`. A first save
 * (0: none saved yet) may carry `firstVersion`, which must be above what the machine applied, or it ignores the document.
 */
export async function sealMachineSettingsInput(
  keys: Keys,
  machine: string,
  settings: MachineSettings,
  expectedVersion: number,
  firstVersion?: number,
): Promise<MachineSettingsInput> {
  const version = expectedVersion === 0 ? (firstVersion ?? 1) : expectedVersion + 1;
  const document = await checked(() => sealMachineSettings(sealerFor(keys), machine, { ...settings, version }));
  return { machine, document, version, expectedVersion };
}
