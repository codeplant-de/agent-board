// `board intake [list | add | rm | run]`: the intake scripts of this machine's config.json (see intake/). `add` and `rm` rewrite the
// `intakeScripts` key and nothing else; `run` runs one script once in the foreground through the pipeline the intake unit uses.
import { resolve } from 'node:path';
import { formatDuration, INTAKE_CLOSE_MODES } from '@agent-board/shared';
import type { Backend, IntakeClose } from '@agent-board/shared';
import { ReportedFailure, UsageError } from '../cli.mts';
import { expandHome, INTAKE_NAME_RULE, isIntakeName, MAX_INTAKE_SCRIPTS, parseConfig } from '../config/config.mts';
import type { Config, IntakeScript } from '../config/config.mts';
import { readConfigFile } from '../config/config-file.mts';
import { isAllowedDir, isDirectory, tryRealpath } from '../config/dirs.mts';
import { startRun } from '../intake/execute.mts';
import type { RunResult } from '../intake/execute.mts';
import { HEARTBEAT_FRESH_MS } from '../intake/files.mts';
import type { IntakeFiles, RunCounts, RunStatus } from '../intake/files.mts';
import { createPipeline } from '../intake/pipeline.mts';
import type { ScriptStarter } from '../intake/spawn.mts';
import { plainLine } from '../output/terminal.mts';
import { rewriteConfigFile } from './dirs.mts';
import { parseInterval, localTime } from './schedule.mts';

export const SETUP_HINT =
  'the intake unit is not running, so nothing runs this script on its own: run "board setup --enable"';

export interface IntakeDeps {
  configFile: string;
  cwd: string;
  dryRun: boolean;
  print: (line: string) => void;
  files: IntakeFiles;
  now: () => Date;
}

export interface IntakeRunDeps extends IntakeDeps {
  config: Config;
  backend: Backend;
  starter: ScriptStarter;
  env: Record<string, string | undefined>;
  pid: number;
  isAlive: (pid: number) => boolean;
  // Calls the handler on Ctrl-C (or SIGTERM); returns what undoes it.
  onInterrupt: (handler: () => void) => () => void;
  // Calls `tick` every second; returns what stops it.
  every: (tick: () => void) => () => void;
  killGraceMs?: number;
}

export interface IntakeAddFlags {
  every?: string;
  stream?: boolean;
  timeout?: string;
  dir?: string;
  // `--close <mode>`, or false for `--no-close`.
  close?: string | false;
  replace?: boolean;
}

export interface IntakeRow {
  name: string;
  mode: IntakeScript['mode'];
  every: string | null;
  timeout: string | null;
  dir: string;
  close: IntakeClose;
  command: string[];
  last: RunStatus | null;
  next: string | null;
}

const shownCommand = (command: string[]): string => command.map((arg) => plainLine(arg)).join(' ');

function readScripts(configFile: string): Record<string, IntakeScript> {
  const { raw } = readConfigFile(configFile, 'fix it first');
  return parseConfig(raw).intakeScripts ?? {};
}

export function intakeRows(deps: Pick<IntakeDeps, 'configFile' | 'files'>): IntakeRow[] {
  return Object.entries(readScripts(deps.configFile)).map(([name, script]) => {
    const last = deps.files.readStatus(name) ?? null;
    return {
      name,
      mode: script.mode,
      every: script.everyMs === undefined ? null : formatDuration(script.everyMs),
      timeout: script.timeoutMs === undefined ? null : formatDuration(script.timeoutMs),
      dir: script.dir,
      close: script.close,
      command: script.command,
      last,
      next: last?.running === true ? null : (last?.nextRunAt ?? null),
    };
  });
}

const closeNote = (close: IntakeClose): string => {
  if (close === false) return '  no close';
  return close === 'open' ? '  close open' : '';
};

function countsText(counts: RunCounts): string {
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([what, count]) => `${count} ${what}`);
  return parts.length === 0 ? 'nothing' : parts.join(', ');
}

function lastText(last: RunStatus | null): string {
  if (last === null) return 'never run';
  if (last.running) return `running since ${localTime(new Date(last.startedAt))} (${countsText(last.counts)})`;
  const how = last.error
    ? 'could not start'
    : last.timedOut
      ? 'timed out'
      : last.signal !== undefined
        ? `killed by ${last.signal}`
        : `exit ${last.exitCode}`;
  return `${localTime(new Date(last.endedAt ?? last.startedAt))} ${how} (${countsText(last.counts)})`;
}

export function intakeList(deps: IntakeDeps, bold: (text: string) => string = (text) => text): void {
  const rows = intakeRows(deps);
  if (rows.length === 0) {
    deps.print('no intake scripts are registered; "board intake add <name> --every 10m -- <command...>" registers one');
    return;
  }
  deps.print(bold(`intake scripts (${rows.length})`));
  for (const row of rows) {
    const next =
      row.next !== null
        ? row.last?.backoff === true
          ? `starts again ${localTime(new Date(row.next))}`
          : `next ${localTime(new Date(row.next))}`
        : row.mode === 'stream'
          ? row.last?.running === true
            ? 'running'
            : '-'
          : 'next -';
    deps.print(
      `  ${row.name}  ${row.mode === 'stream' ? 'stream' : `every ${row.every}`}  ${plainLine(row.dir)}  last ${lastText(row.last)}  ${next}${closeNote(row.close)}`,
    );
    deps.print(`    ${shownCommand(row.command)}`);
  }
}

function checkedName(name: string | undefined, usage: string): string {
  if (name === undefined) throw new UsageError(usage);
  if (!isIntakeName(name))
    throw new UsageError(`"${plainLine(name).slice(0, 40)}" is not a script name: use ${INTAKE_NAME_RULE}`);
  return name;
}

function unitNote(deps: Pick<IntakeDeps, 'files' | 'now' | 'print'>): void {
  const beat = deps.files.heartbeatAt();
  if (beat === undefined || deps.now().getTime() - beat.getTime() > HEARTBEAT_FRESH_MS)
    deps.print(`note: ${SETUP_HINT}`);
}

export function intakeAdd(deps: IntakeDeps, name: string | undefined, command: string[], flags: IntakeAddFlags): void {
  const checked = checkedName(
    name,
    'board intake add takes a name, --every <duration> or --stream, and -- <command...>',
  );
  if (command.length === 0) throw new UsageError('board intake add needs the command after --: -- <program> [args...]');
  if ((flags.every === undefined) === (flags.stream !== true))
    throw new UsageError('give exactly one of --every <duration> and --stream');
  if (flags.timeout !== undefined && flags.stream === true)
    throw new UsageError('--timeout belongs to a batch script (--every); a stream runs without a pause');
  const close = checkedClose(flags.close);
  const every = flags.every === undefined ? undefined : checkedDuration(flags.every, '--every');
  const timeout = flags.timeout === undefined ? undefined : checkedDuration(flags.timeout, '--timeout');
  const { raw } = readConfigFile(deps.configFile, 'fix it first');
  const config = parseConfig(raw);
  const real = tryRealpath(resolve(deps.cwd, expandHome(flags.dir ?? deps.cwd)));
  if (real === undefined || !isDirectory(real))
    throw new UsageError(`${plainLine(flags.dir ?? deps.cwd)} is not an existing directory`);
  if (!isAllowedDir(config.dirs, real))
    throw new UsageError(
      `${plainLine(real)} is not a listed directory on ${config.machine}, so its tasks would stop in Needs me. Run "board dirs add ${plainLine(real)}" first`,
    );
  const existing = config.intakeScripts ?? {};
  if (Object.hasOwn(existing, checked) && flags.replace !== true)
    throw new UsageError(`${checked} is registered already; --replace changes it`);
  if (!Object.hasOwn(existing, checked) && Object.keys(existing).length >= MAX_INTAKE_SCRIPTS)
    throw new UsageError(`at most ${MAX_INTAKE_SCRIPTS} intake scripts can be registered`);
  const entry = {
    command,
    mode: every === undefined ? 'stream' : 'batch',
    ...(every === undefined ? {} : { every }),
    ...(timeout === undefined ? {} : { timeout }),
    dir: real,
    ...(close === 'todo' ? {} : { close }),
  };
  const rawScripts =
    typeof raw['intakeScripts'] === 'object' && raw['intakeScripts'] !== null ? raw['intakeScripts'] : {};
  const next = { ...raw, intakeScripts: { ...rawScripts, [checked]: entry } };
  parseConfig(next);
  const what = `${Object.hasOwn(existing, checked) ? 'replaced' : 'added'} ${checked}: ${every === undefined ? 'stream' : `every ${every}`}, ${plainLine(real)}`;
  if (deps.dryRun) deps.print(`DRY ${what} (in ${deps.configFile})`);
  else {
    rewriteConfigFile(deps.configFile, () => next);
    deps.print(what);
    unitNote(deps);
  }
}

function checkedClose(flag: string | false | undefined): IntakeClose {
  if (flag === undefined) return 'todo';
  if (flag === false) return false;
  const mode = INTAKE_CLOSE_MODES.find((candidate) => candidate === flag);
  if (mode === undefined)
    throw new UsageError(`--close takes ${INTAKE_CLOSE_MODES.join(' or ')}, not "${plainLine(flag).slice(0, 40)}"`);
  return mode;
}

function checkedDuration(text: string, flag: string): string {
  try {
    parseInterval(text);
  } catch (error) {
    if (error instanceof UsageError) throw new UsageError(`${flag}: ${error.message}`);
    throw error;
  }
  return text.trim();
}

export function intakeRemove(deps: IntakeDeps, name: string | undefined): void {
  const checked = checkedName(name, 'board intake rm takes a script name');
  const { raw } = readConfigFile(deps.configFile, 'fix it first');
  const scripts = parseConfig(raw).intakeScripts ?? {};
  if (!Object.hasOwn(scripts, checked))
    throw new UsageError(
      `no intake script "${checked}"; ${Object.keys(scripts).length === 0 ? 'none is registered' : `the registered ones are ${Object.keys(scripts).join(', ')}`}`,
    );
  const rawScripts = raw['intakeScripts'] as Record<string, unknown>;
  const { [checked]: _gone, ...rest } = rawScripts;
  const { intakeScripts: _scripts, ...others } = raw;
  const next = Object.keys(rest).length === 0 ? others : { ...raw, intakeScripts: rest };
  if (deps.dryRun) {
    deps.print(`DRY removed ${checked} and its key state (in ${deps.configFile})`);
    return;
  }
  rewriteConfigFile(deps.configFile, () => next);
  deps.files.removeScript(checked);
  deps.print(
    `removed ${checked} and the keys it remembered: the tasks it made are no longer closed when their items disappear. A run in progress is stopped by the intake unit within a few seconds.`,
  );
}

const resultLine = (result: RunResult): string => {
  const how = result.error
    ? `could not be started: ${plainLine(result.error)}`
    : result.timedOut
      ? 'timed out'
      : result.stopped === 'interrupt'
        ? 'interrupted'
        : result.signal !== undefined
          ? `killed by ${result.signal}`
          : `exit ${result.exitCode}`;
  return `${how}; ${countsText(result.counts)}`;
};

export async function intakeRun(deps: IntakeRunDeps, name: string | undefined): Promise<void> {
  const checked = checkedName(name, 'board intake run takes a script name');
  const script = deps.config.intakeScripts?.[checked];
  if (script === undefined)
    throw new UsageError(
      `no intake script "${checked}"; ${Object.keys(deps.config.intakeScripts ?? {}).length === 0 ? 'none is registered' : `the registered ones are ${Object.keys(deps.config.intakeScripts ?? {}).join(', ')}`}`,
    );
  if (!isAllowedDir(deps.config.dirs, script.dir))
    throw new UsageError(
      `${plainLine(script.dir)} is not a listed directory on ${deps.config.machine}: run "board dirs add ${plainLine(script.dir)}"`,
    );
  const lock = deps.files.acquireLock(checked, deps.pid, deps.isAlive);
  if (!lock.ok)
    throw new UsageError(
      `${checked} is running now (pid ${lock.pid}: the intake unit, or another "board intake run"); try again when it ends`,
    );
  try {
    const pipeline = createPipeline({
      name: checked,
      script,
      config: () => deps.config,
      backend: deps.backend,
      files: deps.files,
      now: deps.now,
      log: deps.print,
      dryRun: deps.dryRun,
    });
    const previous = deps.files.readStatus(checked);
    const status = (extra: Partial<RunStatus> & Pick<RunStatus, 'startedAt' | 'running' | 'counts'>): RunStatus => ({
      mode: script.mode,
      exitCode: null,
      timedOut: false,
      restarts: 0,
      ...(previous?.nextRunAt === undefined ? {} : { nextRunAt: previous.nextRunAt }),
      ...extra,
    });
    const run = startRun({
      name: checked,
      script,
      pipeline,
      starter: deps.starter,
      now: deps.now,
      env: deps.env,
      log: deps.print,
      ...(deps.killGraceMs === undefined ? {} : { killGraceMs: deps.killGraceMs }),
    });
    if (!deps.dryRun)
      deps.files.writeStatus(
        checked,
        status({ startedAt: run.startedAt.toISOString(), running: true, counts: pipeline.counts() }),
      );
    const untick = deps.every(() => {
      deps.files.refreshLock(checked, deps.pid);
      run.tick();
    });
    const unhook = deps.onInterrupt(() => run.stop('interrupt'));
    let result: RunResult;
    try {
      result = await run.done;
    } finally {
      untick();
      unhook();
    }
    deps.print(resultLine(result));
    if (!deps.dryRun)
      deps.files.writeStatus(
        checked,
        status({
          startedAt: result.startedAt.toISOString(),
          endedAt: result.endedAt.toISOString(),
          running: false,
          exitCode: result.exitCode,
          ...(result.signal === undefined ? {} : { signal: result.signal }),
          timedOut: result.timedOut,
          ...(result.error === undefined ? {} : { error: result.error }),
          counts: result.counts,
        }),
      );
    const interrupted = result.stopped === 'interrupt';
    if (
      !interrupted &&
      (result.exitCode !== 0 || result.timedOut || result.counts.failed > 0 || result.counts.rejected > 0)
    )
      throw new ReportedFailure(`${checked} did not finish cleanly`);
    if (interrupted && result.counts.failed > 0) throw new ReportedFailure(`${checked} did not finish cleanly`);
  } finally {
    deps.files.releaseLock(checked, deps.pid);
  }
}
