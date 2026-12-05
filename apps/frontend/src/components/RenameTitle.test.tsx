import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../lib/trpc';
import { RenameTitle } from './RenameTitle';

const renameTask = vi.hoisted(() => vi.fn(async (_: unknown) => ({})));

vi.mock('../lib/trpc', () => ({
  useTRPC: () => ({
    tasks: { rename: { mutationOptions: () => ({ mutationFn: renameTask }) } },
  }),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

const task = (overrides: Partial<BoardTask> = {}): BoardTask =>
  ({
    id: 'task0001',
    status: 'running',
    title: 'Old title',
    titleSet: true,
    titleBy: 'user',
    input: 'Old prompt',
    createdBy: 'user',
    scheduleId: null,
    agent: 'reviewer',
    unreadable: [],
    ...overrides,
  }) as BoardTask;

function renderWith(ui: React.ReactNode) {
  render(
    <MantineProvider>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        {ui}
      </QueryClientProvider>
    </MantineProvider>,
  );
}

const retype = async (text: string) => {
  const field = await screen.findByLabelText('Title');
  await userEvent.clear(field);
  if (text !== '') await userEvent.type(field, text);
};

beforeEach(() => {
  renameTask.mockReset().mockResolvedValue({});
});

describe('RenameTitle', () => {
  it.each(['todo', 'running', 'waiting', 'needs-me', 'done'] as const)('offers the rename in %s', (status) => {
    renderWith(<RenameTitle task={task({ status })} />);
    expect(screen.getByRole('button', { name: 'Rename task' })).toBeInTheDocument();
  });

  it('opens with the title filled in and saves nothing until it changes', async () => {
    renderWith(<RenameTitle task={task()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rename task' }));
    expect(await screen.findByLabelText('Title')).toHaveValue('Old title');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('sends the task as the page shows it, with its agent, and the new title', async () => {
    renderWith(<RenameTitle task={task()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rename task' }));
    await retype('New title');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(renameTask).toHaveBeenCalled());
    expect(renameTask.mock.calls[0]?.[0]).toMatchObject({
      target: { id: 'task0001', agent: 'reviewer', title: 'Old title' },
      title: 'New title',
    });
    await waitFor(() => expect(screen.queryByLabelText('Title')).not.toBeInTheDocument());
  });

  it('sends an empty title, which gives the naming back to the agent', async () => {
    renderWith(<RenameTitle task={task()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rename task' }));
    await retype('');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(renameTask).toHaveBeenCalled());
    expect(renameTask.mock.calls[0]?.[0]).toMatchObject({ title: '' });
  });

  it('shows the refusal in the dialog and keeps what was typed', async () => {
    renameTask.mockRejectedValue(new Error('no such task'));
    renderWith(<RenameTitle task={task()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rename task' }));
    await retype('New title');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('no such task')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('New title');
  });

  it('says so when the agent wrote the title, and not otherwise', () => {
    renderWith(<RenameTitle task={task({ titleSet: false, titleBy: 'agent' })} />);
    expect(screen.getByTestId('named-by-agent')).toHaveTextContent('Named by the agent');
  });

  it.each(['user', 'default'] as const)('says nothing about the agent for a title that is %s', (titleBy) => {
    renderWith(<RenameTitle task={task({ titleBy, titleSet: titleBy === 'user' })} />);
    expect(screen.queryByTestId('named-by-agent')).not.toBeInTheDocument();
  });
});
