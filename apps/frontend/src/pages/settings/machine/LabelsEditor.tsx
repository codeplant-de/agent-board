import { ActionIcon, Badge, Code, Group, Stack, Text, TextInput } from '@mantine/core';
import { IconTrash } from '@tabler/icons-react';
import type { MachineDir } from '@agent-board/shared';
import { settingHelp } from './settingHelp';
import type { DraftProblems, SettingsDraft } from './settingsDraft';

interface Props {
  draft: SettingsDraft;
  problems: DraftProblems['labels'];
  /** The directories the machine lists; null when it listed none. */
  dirs: MachineDir[] | null;
  onChange: (draft: SettingsDraft) => void;
}

/** A label for each directory the machine lists; a label for a path it no longer lists can be removed. */
export function LabelsEditor({ draft, problems, dirs, onChange }: Props) {
  const listed = (dirs ?? []).map(({ path }) => path);
  const unlisted = Object.keys(draft.labels).filter((path) => !listed.includes(path));
  const setLabel = (path: string, label: string) => onChange({ ...draft, labels: { ...draft.labels, [path]: label } });
  const removeLabel = (path: string) => {
    const { [path]: _removed, ...rest } = draft.labels;
    onChange({ ...draft, labels: rest });
  };

  return (
    <Stack gap="xs">
      <div>
        <Text fw={500} size="sm">
          Directory labels
        </Text>
        <Text size="xs" c="dimmed">
          {settingHelp('dirs.<path>.label')} The paths are the ones the machine lists; an empty label is none.
        </Text>
      </div>
      {dirs === null && (
        <Text size="sm" c="dimmed">
          The machine has not listed its directories.
        </Text>
      )}
      {dirs !== null && listed.length === 0 && (
        <Text size="sm" c="dimmed">
          The machine lists no directories.
        </Text>
      )}
      {[...listed, ...unlisted].map((path) => (
        <Group key={path} align="flex-start" wrap="nowrap" gap="xs">
          <Code mt={6} style={{ flex: 1, overflowWrap: 'anywhere' }}>
            {path}
          </Code>
          <TextInput
            flex={1}
            aria-label={`Label of ${path}`}
            value={draft.labels[path] ?? ''}
            error={problems[path]}
            onChange={(event) => setLabel(path, event.currentTarget.value)}
          />
          {unlisted.includes(path) && dirs !== null ? (
            <Badge mt={8} color="yellow" variant="light">
              not listed
            </Badge>
          ) : null}
          {unlisted.includes(path) && (
            <ActionIcon
              mt={4}
              variant="subtle"
              color="red"
              aria-label={`Remove the label of ${path}`}
              onClick={() => removeLabel(path)}
            >
              <IconTrash size={16} />
            </ActionIcon>
          )}
        </Group>
      ))}
    </Stack>
  );
}
