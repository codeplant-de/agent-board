import { Button, Group, Text } from '@mantine/core';
import { useMutation } from '@tanstack/react-query';
import { continuationOf } from '../lib/handover';
import { clock, stamp } from '../lib/time';
import { useTRPC, type BoardTask, type ThreadNote } from '../lib/trpc';
import { useNow } from '../lib/useNow';

interface Props {
  task: BoardTask;
  thread: ThreadNote[];
}

/**
 * How the next run continues once the last run left a hand-over: in its session or fresh from the hand-over, by what the
 * cache of the session allows unless you chose. Nothing when there is no hand-over to choose from.
 */
export function NextRunLine({ task, thread }: Props) {
  const trpc = useTRPC();
  const setContinueFrom = useMutation(trpc.tasks.setContinueFrom.mutationOptions());
  const now = useNow(30_000);
  const next = continuationOf({ task, thread, now: new Date(now) });
  if (next === undefined) return null;
  const { way, chosen, expiresAt } = next;
  const warm = now < expiresAt.getTime();
  const time = clock(expiresAt, now);
  const text =
    way === 'session'
      ? `Next run resumes its session — ${warm ? `cache warm until ${time}` : `cache expired at ${time}`}`
      : `Next run starts fresh from the hand-over — the session's cache ${warm ? 'expires' : 'expired'} at ${time}`;
  const set = (continueFrom: 'session' | 'handover' | null) => setContinueFrom.mutate({ id: task.id, continueFrom });
  return (
    <Group gap="xs" data-testid="next-run">
      <Text size="sm" title={stamp(expiresAt)}>
        {text}
        {chosen && ' (your choice)'}
      </Text>
      <Button
        size="compact-xs"
        variant="default"
        loading={setContinueFrom.isPending}
        onClick={() => set(way === 'session' ? 'handover' : 'session')}
      >
        {way === 'session' ? 'Start fresh from hand-over' : 'Resume session instead'}
      </Button>
      {chosen && (
        <Button size="compact-xs" variant="subtle" color="gray" onClick={() => set(null)}>
          Back to automatic
        </Button>
      )}
    </Group>
  );
}
