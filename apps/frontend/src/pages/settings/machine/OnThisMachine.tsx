import { AUTO_UPDATES, type MachineCatalog, type MachineDir } from '@agent-board/shared';
import { Badge, Code, Group, Stack, Text, Title } from '@mantine/core';

interface Props {
  name: string;
  catalog: MachineCatalog | null;
  /** The directories the machine lists; null when it listed none. */
  dirs: MachineDir[] | null;
}

function Command({ children }: { children: string }) {
  return (
    <Text size="xs" c="dimmed">
      Change it on the machine with <Code>{children}</Code>.
    </Text>
  );
}

/** What stays on the machine, as it last reported it: read-only here, each with the command that changes it. */
export function OnThisMachine({ name, catalog, dirs }: Props) {
  const agents = Object.keys(catalog?.agents?.hashes ?? {}).sort();
  const unusable = catalog?.agents?.errors ?? {};
  return (
    <Stack>
      <div>
        <Title order={5}>On this machine</Title>
        <Text size="sm" c="dimmed">
          These stay in the files of the machine <Code>{name}</Code>. What is shown is what the machine last reported.
        </Text>
      </div>
      <div>
        <Text fw={500} size="sm">
          Automatic update
        </Text>
        <Text size="sm">{catalog?.autoUpdate ?? 'not reported'}</Text>
        <Command>{`board config set autoUpdate <${AUTO_UPDATES.join('|')}>`}</Command>
      </div>
      <div>
        <Text fw={500} size="sm">
          Directories
        </Text>
        {dirs === null && (
          <Text size="sm" c="dimmed">
            The machine has not listed its directories.
          </Text>
        )}
        {dirs?.length === 0 && (
          <Text size="sm" c="dimmed">
            The machine lists no directories.
          </Text>
        )}
        <Stack gap={2}>
          {(dirs ?? []).map(({ path, default: isDefault, lane }) => (
            <Group key={path} gap="xs">
              <Code>{path}</Code>
              {isDefault === true && (
                <Badge size="xs" variant="light">
                  default
                </Badge>
              )}
              {lane !== undefined && (
                <Badge size="xs" variant="light" color="grape">
                  lane {lane}
                </Badge>
              )}
            </Group>
          ))}
        </Stack>
        <Command>board dirs set default true &lt;path&gt;, or board dirs set lane &lt;name&gt; &lt;path&gt;</Command>
      </div>
      <div>
        <Text fw={500} size="sm">
          Agents
        </Text>
        {catalog?.agents === undefined && (
          <Text size="sm" c="dimmed">
            The machine has not reported its agents.
          </Text>
        )}
        {catalog?.agents !== undefined && agents.length === 0 && (
          <Text size="sm" c="dimmed">
            The machine has no agents.
          </Text>
        )}
        <Stack gap={2}>
          {agents.map((agent) => (
            <Group key={agent} gap="xs">
              <Code>{agent}</Code>
              {unusable[agent] !== undefined && (
                <Text size="xs" c="red">
                  unusable: {unusable[agent]}
                </Text>
              )}
            </Group>
          ))}
        </Stack>
        <Command>board agents</Command>
      </div>
    </Stack>
  );
}
