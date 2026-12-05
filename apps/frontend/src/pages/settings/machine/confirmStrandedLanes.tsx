import type { MachineDir } from '@agent-board/shared';
import { Text } from '@mantine/core';
import { modals } from '@mantine/modals';

interface Options {
  title: string;
  confirm: string;
  cancel: string;
  /** The directories that name a lane the settings will not have. */
  users: MachineDir[];
  onConfirm: () => void;
}

/** Asks before the settings lose a lane that directories of the machine name: those directories' lane setting is then ignored. */
export function confirmStrandedLanes({ title, confirm, cancel, users, onConfirm }: Options): void {
  modals.openConfirmModal({
    title,
    children: (
      <Text size="sm">
        {users.length === 1 ? 'A directory on this machine names' : `${users.length} directories on this machine name`}{' '}
        a lane that is gone: {users.map(({ path, lane }) => `${path} (${lane})`).join(', ')}. The machine ignores that
        setting with a warning; change it with <code>board dirs set lane</code> on the machine.
      </Text>
    ),
    labels: { confirm, cancel },
    confirmProps: { color: 'red' },
    onConfirm,
  });
}
