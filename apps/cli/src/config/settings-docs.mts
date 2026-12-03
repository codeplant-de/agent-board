import { childSettings } from '@agent-board/shared';
import type { MachineSetting } from '@agent-board/shared';

export const KEYS_START = '<!-- config-keys:start -->';
export const KEYS_END = '<!-- config-keys:end -->';
export const BOARD_START = '<!-- board-keys:start -->';
export const BOARD_END = '<!-- board-keys:end -->';
export const DIRS_START = '<!-- dirs-settings:start -->';
export const DIRS_END = '<!-- dirs-settings:end -->';

const SETUP_PAGE = 'setup.md';

// A table the way prettier writes one (padded cells), so the generated text is what `pnpm format` leaves alone.
function table(header: string[], rows: string[][]): string {
  const cell = (text: string): string => text.replaceAll('|', '\\|');
  const cells = [header, ...rows].map((row) => row.map(cell));
  const widths = header.map((_, column) => Math.max(...cells.map((row) => row[column]?.length ?? 0)));
  const line = (row: string[]): string =>
    `| ${row.map((text, column) => text.padEnd(widths[column] ?? 0)).join(' | ')} |`;
  const rule = `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`;
  return [line(cells[0] ?? []), rule, ...cells.slice(1).map(line)].join('\n');
}

// A link inside setup.md is the anchor alone.
const linkOf = (href: string): string => (href.startsWith(`${SETUP_PAGE}#`) ? href.slice(SETUP_PAGE.length) : href);

const meaning = (setting: MachineSetting, hereHref?: string): string =>
  setting.docs === undefined || setting.docs.href === hereHref
    ? setting.description
    : `${setting.description} See [${setting.docs.label}](${linkOf(setting.docs.href)}).`;

function defaultCell(setting: MachineSetting): string {
  if (setting.defaultText !== undefined) return setting.defaultText;
  const { default: value } = setting;
  if (value === undefined) return 'Absent.';
  return typeof value === 'number' ? String(value) : `\`${typeof value === 'string' ? value : JSON.stringify(value)}\``;
}

const nameOf = (setting: MachineSetting): string => `\`${setting.path.split('.').at(-1) ?? ''}\``;

/** The table of the keys of config.json, for the Config section of docs/setup.md. The tuning keys are on the board. */
export function renderKeysTable(): string {
  return table(
    ['Key', 'Meaning', 'Default'],
    childSettings('')
      .filter((setting) => setting.scope === 'local')
      .map((setting) => [nameOf(setting), meaning(setting), defaultCell(setting)]),
  );
}

/** The table of the tuning settings the board holds for a machine, the label of a directory last. */
export function renderBoardKeysTable(): string {
  const label = childSettings('dirs.<path>').find((setting) => setting.scope === 'board');
  return table(
    ['Setting', 'Meaning', 'Default'],
    [...childSettings('').filter((setting) => setting.scope === 'board'), ...(label === undefined ? [] : [label])].map(
      (setting) => [
        setting.path.startsWith('dirs.') ? '`labels`' : nameOf(setting),
        meaning(setting),
        defaultCell(setting),
      ],
    ),
  );
}

/** The table of the settings of a `dirs` entry that live in config.json. */
export function renderDirsTable(): string {
  return table(
    ['Setting', 'Meaning'],
    childSettings('dirs.<path>')
      .filter((setting) => setting.scope === 'local')
      .map((setting) => [nameOf(setting), meaning(setting, `${SETUP_PAGE}#dirs`)]),
  );
}

function replaceBlock(doc: string, start: string, end: string, body: string): string {
  const from = doc.indexOf(start);
  const to = doc.indexOf(end);
  if (from === -1 || to === -1 || to < from) throw new Error(`docs/setup.md has no block between ${start} and ${end}`);
  return `${doc.slice(0, from)}${start}\n\n${body}\n\n${doc.slice(to)}`;
}

/** docs/setup.md with its generated tables replaced. */
export function withSettingsDocs(doc: string): string {
  return replaceBlock(
    replaceBlock(
      replaceBlock(doc, KEYS_START, KEYS_END, renderKeysTable()),
      BOARD_START,
      BOARD_END,
      renderBoardKeysTable(),
    ),
    DIRS_START,
    DIRS_END,
    renderDirsTable(),
  );
}
