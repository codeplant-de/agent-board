import { type MachineDir, USAGE_HOLD_PRIORITIES, type Priority } from '@agent-board/shared';
import { Select, Stack, Switch, Text, TextInput } from '@mantine/core';
import { LabelsEditor } from './LabelsEditor';
import { LanesEditor } from './LanesEditor';
import { settingHelp } from './settingHelp';
import type { DraftProblems, SettingsDraft } from './settingsDraft';

interface Props {
  draft: SettingsDraft;
  problems: DraftProblems;
  dirs: MachineDir[] | null;
  onChange: (draft: SettingsDraft) => void;
}

const NUMBERS = [
  { path: 'pauseAfterMinutes', label: 'Pause after', unit: ' minutes' },
  { path: 'inactivityMinutes', label: 'Inactivity limit', unit: ' minutes' },
  { path: 'maxRunHours', label: 'Maximum run time', unit: ' hours' },
] as const;

const isPriority = (value: string | null): value is Priority =>
  USAGE_HOLD_PRIORITIES.some((priority) => priority === value);

/** The tuning settings the board holds for a machine, as one form. */
export function BoardSettingsForm({ draft, problems, dirs, onChange }: Props) {
  return (
    <Stack>
      <LanesEditor draft={draft} problems={problems.lanes} dirs={dirs} onChange={onChange} />
      {NUMBERS.map(({ path, label, unit }) => (
        <TextInput
          key={path}
          label={`${label} (${unit.trim()})`}
          description={settingHelp(path, unit)}
          value={draft[path]}
          inputMode="numeric"
          error={problems[path]}
          onChange={(event) => onChange({ ...draft, [path]: event.currentTarget.value })}
        />
      ))}
      <Stack gap="xs">
        <Switch
          label="Hold tasks back while Claude usage is high"
          description={settingHelp('usageLimits')}
          checked={draft.limited}
          onChange={(event) => onChange({ ...draft, limited: event.currentTarget.checked })}
        />
        {draft.limited && (
          <>
            <TextInput
              label="5-hour limit (percent)"
              description={settingHelp('usageLimits.fiveHour')}
              value={draft.fiveHour}
              inputMode="numeric"
              error={problems.fiveHour}
              onChange={(event) => onChange({ ...draft, fiveHour: event.currentTarget.value })}
            />
            <TextInput
              label="7-day limit (percent)"
              description={settingHelp('usageLimits.sevenDay')}
              value={draft.sevenDay}
              inputMode="numeric"
              error={problems.sevenDay}
              onChange={(event) => onChange({ ...draft, sevenDay: event.currentTarget.value })}
            />
            <Select
              label="Lowest priority that still starts"
              description={settingHelp('usageLimits.priority')}
              data={[...USAGE_HOLD_PRIORITIES]}
              value={draft.priority}
              allowDeselect={false}
              onChange={(priority) => isPriority(priority) && onChange({ ...draft, priority })}
            />
          </>
        )}
        {!draft.limited && (
          <Text size="xs" c="dimmed">
            No limits: the machine holds nothing back for usage.
          </Text>
        )}
      </Stack>
      <Stack gap="xs">
        <Switch
          label="Write a hand-over before the prompt cache expires"
          description={settingHelp('handover')}
          checked={draft.handover}
          onChange={(event) => onChange({ ...draft, handover: event.currentTarget.checked })}
        />
        {draft.handover && (
          <>
            <TextInput
              label="Start after (minutes)"
              description={settingHelp('handover.afterMinutes')}
              value={draft.handoverAfterMinutes}
              inputMode="numeric"
              error={problems.handoverAfterMinutes}
              onChange={(event) => onChange({ ...draft, handoverAfterMinutes: event.currentTarget.value })}
            />
            <TextInput
              label="Smallest context (tokens)"
              description={settingHelp('handover.minContextTokens')}
              value={draft.handoverMinContextTokens}
              inputMode="numeric"
              error={problems.handoverMinContextTokens}
              onChange={(event) => onChange({ ...draft, handoverMinContextTokens: event.currentTarget.value })}
            />
          </>
        )}
      </Stack>
      <LabelsEditor draft={draft} problems={problems.labels} dirs={dirs} onChange={onChange} />
    </Stack>
  );
}
