// A hand-over: a summary the agent of a parked task writes for its successor while the prompt cache of its Claude session is
// still warm. Once the cache has expired, resuming the session would write its whole context to the cache again, so the next
// run starts a fresh session from the hand-over instead, unless the user chose otherwise (`Task.continueFrom`).
// See docs/workers.md#hand-over-before-the-cache-expires.
import type { ContinueFrom } from './contract.mts';

/** The first line of a hand-over note. The worker posts it as an agent comment; the summary follows after a blank line. */
export const HANDOVER_MARKER = 'agent-board: hand-over';

/** The start of the dispatcher's note for every run it starts (`agent-board: started <iso> (…)`). */
export const RUN_START_MARKER = 'agent-board: started';

/** How long the prompt cache of a board session lives after its last request: Claude Code's 1-hour TTL for main sessions. */
export const CACHE_TTL_MINUTES = 60;

/**
 * The latest a hand-over run may start, in minutes after the session's last request. Its first request has to reach the cache
 * before it expires, and a summary of a cold session costs as much as the resume it is meant to save.
 */
export const HANDOVER_LATEST_MINUTES = 55;

/** The fields of a note the hand-over helpers read; the CLI's `Note` and the browser's thread notes both have them. */
export interface HandoverNoteLike {
  author: string;
  kind: string;
  text: string;
  createdAt: Date;
  unreadable?: boolean;
  suggestion?: string;
}

/** Whether a note is a hand-over: an agent comment that starts with the marker and carries no suggested reply. */
export function isHandoverNote(note: HandoverNoteLike): boolean {
  return (
    note.author === 'agent' &&
    note.kind === 'comment' &&
    note.unreadable !== true &&
    note.suggestion === undefined &&
    note.text.startsWith(HANDOVER_MARKER)
  );
}

/** The summary of a hand-over note: its text after the marker line. */
export function handoverSummary(note: Pick<HandoverNoteLike, 'text'>): string {
  return note.text
    .slice(HANDOVER_MARKER.length)
    .replace(/^[^\n]*\n/, '')
    .trim();
}

/** The note text the worker posts for a summary. */
export function handoverNoteText(summary: string): string {
  return `${HANDOVER_MARKER}\n\n${summary.trim()}`;
}

const isRunStart = (note: HandoverNoteLike): boolean =>
  note.author === 'system' && note.unreadable !== true && note.text.startsWith(RUN_START_MARKER);

/** The newest hand-over that came after the task's last run started; undefined when that run has none. */
export function latestHandover<N extends HandoverNoteLike>(notes: readonly N[]): N | undefined {
  const sorted = [...notes].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const lastStart = sorted.findLastIndex(isRunStart);
  return sorted.slice(lastStart + 1).findLast(isHandoverNote);
}

/** When the cache of a session whose last request was at `lastRequestAt` expires. */
export function cacheExpiresAt(lastRequestAt: Date): Date {
  return new Date(lastRequestAt.getTime() + CACHE_TTL_MINUTES * 60_000);
}

export interface Continuation<N> {
  /** The hand-over the session left. */
  handover: N;
  /** When the session's cache expires: the hand-over was its last request. */
  expiresAt: Date;
  /** How the next run continues: in the session, or fresh from the hand-over. */
  way: ContinueFrom;
  /** The user chose `way`; otherwise it is the default, which turns to `handover` at `expiresAt`. */
  chosen: boolean;
}

/**
 * How the next run of a task with a session continues, as the board can tell from the thread: undefined when the task has no
 * session or its last run left no hand-over, so it resumes as always. The worker decides from its own record of the session
 * (see apps/cli/src/worker/handover.mts); this is what the browser and `board show` say about it.
 */
export function nextContinuation<N extends HandoverNoteLike>(input: {
  task: { sessionId: string | null; continueFrom?: ContinueFrom | undefined };
  notes: readonly N[];
  now: Date;
}): Continuation<N> | undefined {
  if (input.task.sessionId === null) return undefined;
  const handover = latestHandover(input.notes);
  if (handover === undefined) return undefined;
  const expiresAt = cacheExpiresAt(handover.createdAt);
  const chosen = input.task.continueFrom;
  if (chosen !== undefined) return { handover, expiresAt, way: chosen, chosen: true };
  return { handover, expiresAt, way: input.now >= expiresAt ? 'handover' : 'session', chosen: false };
}
