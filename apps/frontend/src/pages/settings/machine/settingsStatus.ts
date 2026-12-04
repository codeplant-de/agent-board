import type { CatalogSettings } from '@agent-board/shared';

export interface SettingsStatus {
  text: string;
  color: 'teal' | 'yellow' | 'red' | 'dimmed';
}

/**
 * What the machine said about the settings it applies, next to the version the board holds. The machine reports it in its
 * catalogue, so it is advice and as old as the catalogue: `reported` is undefined when the machine sent none.
 */
export function settingsStatus(boardVersion: number | null, reported: CatalogSettings | undefined): SettingsStatus {
  if (reported === undefined)
    return { text: 'Unknown: the machine has not reported which settings it applies.', color: 'dimmed' };
  const { applied, error } = reported;
  if (boardVersion === null)
    return applied === null
      ? { text: 'No settings saved yet: the machine runs on the defaults.', color: 'dimmed' }
      : { text: `The machine applies v${applied}, and the board holds no settings.`, color: 'yellow' };
  if (applied === boardVersion) return { text: `Applied v${boardVersion}`, color: 'teal' };
  if (error !== undefined) return { text: `The machine could not apply v${boardVersion}: ${error}`, color: 'red' };
  if (applied === null || applied < boardVersion)
    return { text: `Saved v${boardVersion}, waiting for the machine`, color: 'yellow' };
  return { text: `The machine applies v${applied}, newer than the board's v${boardVersion}.`, color: 'yellow' };
}
