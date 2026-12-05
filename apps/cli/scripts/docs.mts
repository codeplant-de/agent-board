// Rewrites what is generated: the command reference in docs/cli.md, the settings tables in docs/setup.md and config.schema.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withCommandsDoc } from '../src/commands/docs.mts';
import { configSchemaText } from '../src/config/schema.mts';
import { withSettingsDocs } from '../src/config/settings-docs.mts';

function refresh(url: string, label: string, generate: (current: string) => string): void {
  const path = fileURLToPath(new URL(url, import.meta.url));
  const current = readFileSync(path, 'utf8');
  const updated = generate(current);
  if (updated === current) console.log(`${label} is up to date`);
  else {
    writeFileSync(path, updated);
    console.log(`${label} updated`);
  }
}

refresh('../../../docs/cli.md', 'docs/cli.md', withCommandsDoc);
refresh('../../../docs/setup.md', 'docs/setup.md', withSettingsDocs);
refresh('../config.schema.json', 'apps/cli/config.schema.json', configSchemaText);
