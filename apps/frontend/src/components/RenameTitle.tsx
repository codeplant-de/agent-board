import { ActionIcon, Alert, Button, Group, Modal, Stack, Text, TextInput, Title } from '@mantine/core';
import { IconPencil } from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage, useTRPC, type BoardTask } from '../lib/trpc';

interface FormProps {
  title: string;
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onSave: (title: string) => void;
}

function RenameForm({ title, pending, error, onCancel, onSave }: FormProps) {
  const [newTitle, setNewTitle] = useState(title);
  const unchanged = newTitle === title;
  const save = () => {
    if (!unchanged && !pending) onSave(newTitle);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <Stack>
        <TextInput
          label="Title"
          value={newTitle}
          onChange={(event) => setNewTitle(event.currentTarget.value)}
          placeholder="Empty: the agent names it"
          data-autofocus
        />
        <Text size="xs" c="dimmed">
          The old title stays in a note on the task. Leave the title empty to let the agent name the task after its
          first turn; until it does, the first line of the prompt stands in.
        </Text>
        {error !== null && error !== undefined && (
          <Alert color="red" variant="light" title="Not renamed">
            <Text size="sm">{errorMessage(error)}</Text>
          </Alert>
        )}
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={unchanged} loading={pending}>
            Save
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/**
 * The title of a task with a pencil that renames it, in any status. Saving seals the new title as yours in the browser and keeps
 * the old one in a note of the task; an empty title gives the naming back to the agent.
 */
export function RenameTitle({ task }: { task: BoardTask }) {
  const trpc = useTRPC();
  const rename = useMutation(trpc.tasks.rename.mutationOptions());
  const [opened, setOpened] = useState(false);
  const close = () => {
    setOpened(false);
    rename.reset();
  };
  return (
    <>
      <Group gap="xs" wrap="nowrap" align="flex-start">
        <Title order={3} className="wrap-anywhere">
          {task.title}
        </Title>
        <ActionIcon variant="subtle" color="gray" size="sm" aria-label="Rename task" onClick={() => setOpened(true)}>
          <IconPencil size={14} />
        </ActionIcon>
      </Group>
      {task.titleBy === 'agent' && (
        <Text size="xs" c="dimmed" data-testid="named-by-agent">
          Named by the agent
        </Text>
      )}
      <Modal opened={opened} onClose={close} title="Rename task" size="md">
        <RenameForm
          title={task.title}
          pending={rename.isPending}
          error={rename.error}
          onCancel={close}
          onSave={(title) =>
            rename.mutate({ target: { ...task, agent: task.agent ?? null }, title }, { onSuccess: close })
          }
        />
      </Modal>
    </>
  );
}
