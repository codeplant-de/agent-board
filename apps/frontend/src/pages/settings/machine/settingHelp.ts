import { limitsOf, machineSetting } from '@agent-board/shared';

const plain = (text: string): string => text.replaceAll('`', '');

/** What the registry says of a setting in one line: its description, its default and its limits. */
export function settingHelp(path: string, unit?: string): string {
  const setting = machineSetting(path);
  if (setting === undefined) throw new Error(`${path} is not in the settings registry`);
  const fallback = setting.default === undefined ? undefined : String(setting.default);
  const fallbackText = setting.defaultText ?? (fallback === undefined ? undefined : `${fallback}${unit ?? ''}`);
  return [
    plain(setting.description),
    fallbackText === undefined ? undefined : `Default: ${plain(fallbackText)}`,
    limitsOf(setting).length === 0 ? undefined : `Limits: ${limitsOf(setting).join(', ')}.`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(' ');
}
