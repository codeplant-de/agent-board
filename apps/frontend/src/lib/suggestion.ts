import { isHandover } from './handover';
import type { ThreadNote } from './opening';
import { isWatchNote } from './watches';

/**
 * The reply the agent drafted on its latest comment, while it is still the thread's last word: a note of the user after it
 * means the conversation moved on, and an older comment's suggestion is stale. Watch and hand-over notes are the machine's
 * bookkeeping, not the agent speaking, so they do not hide the comment before them.
 */
export function currentSuggestion(thread: ThreadNote[]): string | undefined {
  const index = thread.findLastIndex(
    (note) => note.author === 'agent' && note.kind === 'comment' && !isWatchNote(note) && !isHandover(note),
  );
  const suggestion = thread[index]?.suggestion;
  if (suggestion === undefined || suggestion.trim() === '') return undefined;
  return thread.slice(index + 1).some((note) => note.author === 'user') ? undefined : suggestion;
}
