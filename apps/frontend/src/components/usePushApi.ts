import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { createPushApi, type PushApi } from '../lib/webPush';
import { useRawTRPC, useRawTRPCClient } from '../lib/trpc';

const FIVE_MINUTES_MS = 5 * 60_000;

export function usePushApi(): PushApi {
  const client = useRawTRPCClient();
  return useMemo(() => createPushApi(client), [client]);
}

/** The server's VAPID public key; `null` while it loads, and when the server sends no push. */
export function usePushPublicKey(): string | null {
  const trpc = useRawTRPC();
  const config = useQuery({ ...trpc.push.config.queryOptions(), staleTime: FIVE_MINUTES_MS });
  return config.data?.publicKey ?? null;
}
