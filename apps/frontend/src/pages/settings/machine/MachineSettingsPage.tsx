import { compareVersions, isSafeMachineName, MACHINE_NAME_RULE } from '@agent-board/shared';
import { Alert, Anchor, Badge, Box, Button, Code, Group, Paper, Stack, Text, Title } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconAlertTriangle, IconInfoCircle } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { QueryStatus } from '../../../components/QueryStatus';
import { ago, stamp } from '../../../lib/time';
import { POLL_MS, useTRPC } from '../../../lib/trpc';
import { BoardSettingsForm } from './BoardSettingsForm';
import { confirmStrandedLanes } from './confirmStrandedLanes';
import { OnThisMachine } from './OnThisMachine';
import {
  changedSections,
  defaultDraft,
  draftFrom,
  mergeDrafts,
  sectionName,
  settingsFromDraft,
  type DraftProblems,
  type SettingsDraft,
} from './settingsDraft';
import { settingsStatus } from './settingsStatus';

/** The first CLI that reads its tuning settings from the board. */
export const BOARD_SETTINGS_CLI = '0.38.0';

const NO_PROBLEMS: DraftProblems = { lanes: {}, labels: {} };

const isConflict = (error: unknown): boolean =>
  error instanceof TRPCClientError && (error.data as { code?: string } | undefined)?.code === 'CONFLICT';

interface Edit {
  /** The version the edits start from: a save over another one is refused. */
  base: number;
  origin: SettingsDraft;
  draft: SettingsDraft;
}

interface Reloaded {
  version: number;
  /** What changed on the board since the edits began, and what the user changed; in words. */
  theirs: string[];
  mine: string[];
}

const list = (ids: string[]): string => ids.map(sectionName).join(', ');

function Reload({ reloaded, onClose }: { reloaded: Reloaded; onClose: () => void }) {
  const both = reloaded.mine.filter((id) => reloaded.theirs.includes(id));
  return (
    <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />} withCloseButton onClose={onClose}>
      The settings changed on another device (now version {reloaded.version}) and were reloaded.
      {reloaded.theirs.length > 0 && <> Changed there: {list(reloaded.theirs)}.</>}
      {reloaded.mine.length > 0 ? <> Your edits are kept: {list(reloaded.mine)}.</> : ' You had no edits.'}
      {both.length > 0 && (
        <> Both changed {list(both)}; saving now replaces the other device&apos;s value with yours.</>
      )}
    </Alert>
  );
}

function MachineSettings({ name }: { name: string }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const machines = useQuery({ ...trpc.machines.list.queryOptions(), refetchInterval: POLL_MS });
  const catalogs = useQuery({ ...trpc.machines.catalogs.queryOptions(), refetchInterval: POLL_MS });
  const settingsQuery = trpc.machines.settings.get.queryOptions({ machine: name });
  const stored = useQuery(settingsQuery);
  const save = useMutation(trpc.machines.settings.set.mutationOptions());
  const [edit, setEdit] = useState<Edit>();
  const [reloaded, setReloaded] = useState<Reloaded>();

  const machine = machines.data?.find((candidate) => candidate.name === name);
  const opened = catalogs.data?.find((candidate) => candidate.name === name);
  const catalog = opened?.catalog ?? null;

  const board = stored.data;
  const document = board?.opened !== undefined && 'document' in board.opened ? board.opened : undefined;
  const ignored = document?.ignored ?? [];
  const unreadable = board?.opened !== undefined && 'problem' in board.opened ? board.opened.problem : undefined;
  const revoked = machine?.revokedAt !== null && machine?.revokedAt !== undefined;
  const locked = ignored.length > 0 || revoked;
  const applied = catalog?.settings?.applied ?? null;
  // The machine applies only a version above the one it has, so a first save after it applied one must go above it.
  const firstVersion = board === null && applied !== null ? applied + 1 : 1;

  const baseDraft = useMemo(() => (document === undefined ? defaultDraft() : draftFrom(document.document)), [document]);
  const draft = edit?.draft ?? baseDraft;
  const result = settingsFromDraft(draft);
  const problems = result.problems ?? NO_PROBLEMS;
  const edited = edit !== undefined && changedSections(edit.origin, edit.draft).length > 0;
  const baseVersion = unreadable === undefined ? (edit?.base ?? board?.version ?? 0) : (board?.version ?? 0);

  const change = (next: SettingsDraft) =>
    setEdit({ base: edit?.base ?? board?.version ?? 0, origin: edit?.origin ?? baseDraft, draft: next });

  const reload = async () => {
    const current = edit ?? { base: baseVersion, origin: baseDraft, draft: baseDraft };
    const latest = await queryClient.fetchQuery({ ...settingsQuery, staleTime: 0 });
    if (latest === null || !('document' in latest.opened) || latest.opened.ignored.length > 0) {
      setReloaded({ version: latest?.version ?? 0, theirs: [], mine: changedSections(current.origin, current.draft) });
      return;
    }
    const theirs = draftFrom(latest.opened.document);
    setReloaded({
      version: latest.version,
      theirs: changedSections(current.origin, theirs),
      mine: changedSections(current.origin, current.draft),
    });
    setEdit({ base: latest.version, origin: theirs, draft: mergeDrafts(current.origin, current.draft, theirs) });
  };

  const write = () => {
    if (result.settings === undefined) return;
    save.mutate(
      {
        machine: name,
        settings: result.settings,
        expectedVersion: baseVersion,
        ...(board === null ? { firstVersion } : {}),
      },
      {
        onSuccess: async () => {
          await queryClient.invalidateQueries({ queryKey: settingsQuery.queryKey });
          setEdit(undefined);
          setReloaded(undefined);
        },
        onError: (error) => {
          if (isConflict(error)) void reload();
        },
      },
    );
  };

  const submit = () => {
    const kept = result.settings?.lanes ?? {};
    const users = (machine?.dirs ?? []).filter(({ lane }) => lane !== undefined && !(lane in kept));
    if (users.length === 0) write();
    else
      confirmStrandedLanes({
        title: 'Save without a lane that a directory names?',
        confirm: 'Save',
        cancel: 'Keep editing',
        users,
        onConfirm: write,
      });
  };

  const replace = () =>
    modals.openConfirmModal({
      title: 'Replace the settings on the board?',
      children: (
        <Text size="sm">
          This replaces the board&apos;s copy of the settings of {name} with the ones in the form. The copy that cannot
          be read is not kept.
        </Text>
      ),
      labels: { confirm: 'Replace', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: submit,
    });

  const tooOld =
    machine?.clientVersion !== null &&
    machine?.clientVersion !== undefined &&
    compareVersions(machine.clientVersion, BOARD_SETTINGS_CLI) < 0;
  const status = settingsStatus(board?.version ?? null, catalog?.settings);
  const reportedAt = opened?.updatedAt;

  return (
    <Paper withBorder p="md">
      <Stack>
        <div>
          <Anchor component={Link} to="/settings/machines" size="sm">
            Machines
          </Anchor>
          <Group gap="xs">
            <Title order={5}>Settings of {name}</Title>
            {machine?.revokedAt && (
              <Badge size="xs" color="red" variant="light">
                revoked
              </Badge>
            )}
          </Group>
        </div>
        <QueryStatus query={machines} what="the machine" />
        {machines.data !== undefined && machine === undefined && (
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
            The board has no machine named {name}.
          </Alert>
        )}
        {machine !== undefined && (
          <>
            {tooOld && (
              <Alert color="orange" variant="light" icon={<IconInfoCircle size={16} />}>
                Update the CLI to use board settings: this machine runs CLI {machine.clientVersion}, and the board holds
                its settings for CLI {BOARD_SETTINGS_CLI} and newer (<Code>board self-update</Code>). You can edit them
                now; the machine picks them up after it updates.
              </Alert>
            )}
            <QueryStatus query={stored} what="the settings" />
            {board !== undefined && (
              <div>
                <Text size="sm" c={status.color}>
                  {status.text}
                </Text>
                <Text size="xs" c="dimmed">
                  {board === null
                    ? 'No settings saved yet.'
                    : `The board holds version ${board.version}, saved ${
                        board.updatedAt === ''
                          ? 'at an unknown time'
                          : `${stamp(board.updatedAt)} (${ago(board.updatedAt)})`
                      }.`}
                  {reportedAt === undefined
                    ? ' The machine has not reported.'
                    : ` The machine reported ${ago(reportedAt)}.`}
                </Text>
              </div>
            )}
            {board === null && (
              <Alert color="blue" variant="light" icon={<IconInfoCircle size={16} />}>
                The board holds no settings for this machine yet, so the form shows the defaults. The machine imports
                the tuning keys of its config.json when it first starts on CLI {BOARD_SETTINGS_CLI} or newer; saving
                here creates version {firstVersion} instead
                {applied === null ? '' : `, above the version ${applied} the machine applies`}.
              </Alert>
            )}
            {unreadable !== undefined && (
              <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />} title="Unreadable settings">
                The settings on the board (version {board?.version}) cannot be read: {unreadable}. The machine keeps the
                version it applied last. The form shows the defaults; replacing writes them as the next version and
                replaces the board&apos;s copy.
              </Alert>
            )}
            {revoked && (
              <Alert color="orange" variant="light" icon={<IconInfoCircle size={16} />} title="Read-only">
                This machine&apos;s token is revoked, so its settings are shown but not saved from here. Issue a new
                token for it under Machines to change them.
              </Alert>
            )}
            {ignored.length > 0 && (
              <Alert color="orange" variant="light" icon={<IconInfoCircle size={16} />} title="Read-only">
                <Stack gap={2}>
                  <Text size="sm">
                    The settings on the board hold keys this browser does not know, so saving from here would drop them.
                    Update the board&apos;s web app and server to edit them, or change them with the CLI.
                  </Text>
                  {ignored.map((note) => (
                    <Text key={note} size="xs">
                      {note}
                    </Text>
                  ))}
                </Stack>
              </Alert>
            )}
            {reloaded !== undefined && <Reload reloaded={reloaded} onClose={() => setReloaded(undefined)} />}
            {problems.other !== undefined && (
              <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
                {problems.other}
              </Alert>
            )}
            {board !== undefined && (
              <Box
                component="fieldset"
                disabled={locked || save.isPending}
                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
              >
                <BoardSettingsForm draft={draft} problems={problems} dirs={machine.dirs} onChange={change} />
              </Box>
            )}
            {board !== undefined && !locked && (
              <Group>
                {unreadable === undefined ? (
                  <Button
                    size="xs"
                    loading={save.isPending}
                    disabled={!edited || result.settings === undefined}
                    onClick={submit}
                  >
                    Save
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    color="red"
                    loading={save.isPending}
                    disabled={result.settings === undefined}
                    onClick={replace}
                  >
                    Replace with these settings
                  </Button>
                )}
                <Button size="xs" variant="default" disabled={!edited} onClick={() => setEdit(undefined)}>
                  Discard changes
                </Button>
              </Group>
            )}
            <OnThisMachine name={name} catalog={catalog} dirs={machine.dirs} />
          </>
        )}
      </Stack>
    </Paper>
  );
}

/** Settings › Machines › one machine: the settings the board holds for it, and what the machine reported of the rest. */
export function MachineSettingsPage() {
  const { name = '' } = useParams();
  if (!isSafeMachineName(name))
    return (
      <Paper withBorder p="md">
        <Stack gap="xs">
          <Title order={5}>Not a machine name</Title>
          <Text size="sm">A machine name is {MACHINE_NAME_RULE}.</Text>
          <Anchor component={Link} to="/settings/machines" size="sm">
            Machines
          </Anchor>
        </Stack>
      </Paper>
    );
  return <MachineSettings name={name} />;
}
