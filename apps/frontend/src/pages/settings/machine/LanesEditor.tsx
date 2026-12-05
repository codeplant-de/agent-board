import { machineSetting, MAX_LANES, type MachineDir } from '@agent-board/shared';
import { ActionIcon, Button, Group, Radio, Stack, Text, TextInput } from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import { useState } from 'react';
import { confirmStrandedLanes } from './confirmStrandedLanes';
import { settingHelp } from './settingHelp';
import { canAddLane, withoutLane, type DraftProblems, type SettingsDraft } from './settingsDraft';

interface Props {
  draft: SettingsDraft;
  problems: DraftProblems['lanes'];
  /** The directories of the machine, to warn about the ones that name a lane that is deleted; null when it listed none. */
  dirs: MachineDir[] | null;
  onChange: (draft: SettingsDraft) => void;
}

/** The lanes of the machine: name, slots and the one default. */
export function LanesEditor({ draft, problems, dirs, onChange }: Props) {
  const [added, setAdded] = useState(0);
  const slotsHelp = settingHelp('lanes.<name>.slots');
  const defaultHelp = machineSetting('lanes.<name>.default')?.description ?? '';

  const change = (key: string, patch: { name?: string; slots?: string }) =>
    onChange({ ...draft, lanes: draft.lanes.map((lane) => (lane.key === key ? { ...lane, ...patch } : lane)) });
  const add = () => {
    setAdded(added + 1);
    const key = `new-${added}`;
    onChange({ ...draft, lanes: [...draft.lanes, { key, name: '', slots: '1' }] });
  };
  const remove = (key: string, name: string) => {
    const users = (dirs ?? []).filter(({ lane }) => lane === name);
    if (users.length === 0) {
      onChange(withoutLane(draft, key));
      return;
    }
    confirmStrandedLanes({
      title: `Delete lane ${name}?`,
      confirm: 'Delete lane',
      cancel: 'Keep it',
      users,
      onConfirm: () => onChange(withoutLane(draft, key)),
    });
  };

  return (
    <Stack gap="xs">
      <div>
        <Text fw={500} size="sm">
          Lanes
        </Text>
        <Text size="xs" c="dimmed">
          {machineSetting('lanes.<name>')?.description} Slots: {slotsHelp} Default: {defaultHelp} At most {MAX_LANES}{' '}
          lanes.
        </Text>
      </div>
      <Radio.Group
        aria-label="Default lane"
        value={draft.defaultLane}
        onChange={(defaultLane) => onChange({ ...draft, defaultLane })}
      >
        <Stack gap="xs">
          {draft.lanes.map(({ key, name, slots }, index) => (
            <Group key={key} align="flex-start" wrap="nowrap" gap="xs">
              <TextInput
                flex={2}
                aria-label={`Name of lane ${index + 1}`}
                value={name}
                error={problems[key]?.name}
                onChange={(event) => change(key, { name: event.currentTarget.value })}
              />
              <TextInput
                flex={1}
                aria-label={`Slots of lane ${index + 1}`}
                value={slots}
                inputMode="numeric"
                error={problems[key]?.slots}
                onChange={(event) => change(key, { slots: event.currentTarget.value })}
              />
              <Radio mt={8} value={key} label="Default" aria-label={`Lane ${index + 1} is the default`} />
              <ActionIcon
                mt={4}
                variant="subtle"
                color="red"
                aria-label={`Remove lane ${index + 1}`}
                disabled={draft.lanes.length === 1}
                onClick={() => remove(key, name)}
              >
                <IconTrash size={16} />
              </ActionIcon>
            </Group>
          ))}
        </Stack>
      </Radio.Group>
      <Group>
        <Button
          size="xs"
          variant="default"
          leftSection={<IconPlus size={14} />}
          disabled={!canAddLane(draft)}
          onClick={add}
        >
          Add lane
        </Button>
      </Group>
    </Stack>
  );
}
