// What the intake scripts keep on this machine. The unit (`board internal intake-scripts`), `board intake` and `board doctor` are
// separate processes and agree through these files alone:
//   <state dir>/intake/                  mode 700
//     .heartbeat                         touched by the unit on every scan; its mtime is the heartbeat
//     <name>.keys.json                   the script's command and dir, and key -> { id, lastSeen, closing? }: the tasks it made, to close them later
//     <name>.status.json                 what the last run (or the running one) did
//     <name>.lock                        the pid that runs the script now, there from its start to its end
//   <log dir>/intake/<name>.log          what the unit logged of each run, with one rotated copy <name>.log.1
// Writes are atomic.
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '@agent-board/shared';
import { getPaths } from '../config/config.mts';
import type { IntakeMode } from '../config/config.mts';
import { plainLine } from '../output/terminal.mts';

// The unit touches its heartbeat every few seconds; one older than this says it is not running.
export const HEARTBEAT_FRESH_MS = 30_000;
// The holder of a lock touches it every few seconds; one older than this is stale, whatever its pid says (a pid is reused).
export const LOCK_STALE_MS = 60_000;

/** What the keys of a script belong to: its command and directory. Keys of another command are not this script's. */
export const scriptIdentity = (script: { command: string[]; dir: string }): string =>
  JSON.stringify([script.command, script.dir]);

export interface KeyEntry {
  // The task of the key, as the board answered the last schedule call for it.
  id: string;
  // The last run that listed the key (scheduled it or kept it).
  lastSeen: string;
  // Closing mode "open": the task was asked to close while it ran, and is Done once its run ends. The key stays until then.
  closing?: true;
}

export type KeyState = Record<string, KeyEntry>;

export interface RunCounts {
  created: number;
  requeued: number;
  rescheduled: number;
  superseded: number;
  exists: number;
  kept: number;
  closed: number;
  rejected: number;
  failed: number;
}

export const NO_COUNTS: RunCounts = {
  created: 0,
  requeued: 0,
  rescheduled: 0,
  superseded: 0,
  exists: 0,
  kept: 0,
  closed: 0,
  rejected: 0,
  failed: 0,
};

export interface RunStatus {
  mode: IntakeMode;
  startedAt: string;
  endedAt?: string;
  running: boolean;
  exitCode: number | null;
  signal?: string;
  timedOut: boolean;
  // Why the script could not be started, or why the run was cut short.
  error?: string;
  counts: RunCounts;
  // A stream: how many times it was started again since the unit started.
  restarts: number;
  // A batch: when the next run is due. A stream in backoff: when it starts again.
  nextRunAt?: string;
  backoff?: boolean;
}

export type LockResult = { ok: true } | { ok: false; pid: number };

export interface IntakeFiles {
  // The keys stored for the script, or none when they were made by another command or directory (`identity`).
  readKeys: (name: string, identity: string) => KeyState;
  writeKeys: (name: string, identity: string, keys: KeyState) => void;
  readStatus: (name: string) => RunStatus | undefined;
  writeStatus: (name: string, status: RunStatus) => void;
  // Forgets the keys and the status of a script (`board intake rm`).
  removeScript: (name: string) => void;
  // Takes the lock of a script unless a live process other than `pid` holds it.
  acquireLock: (name: string, pid: number, isAlive: (pid: number) => boolean) => LockResult;
  releaseLock: (name: string, pid: number) => void;
  // Touches the lock the holder has, so it is not taken for stale.
  refreshLock: (name: string, pid: number) => void;
  touchHeartbeat: (at: Date) => void;
  heartbeatAt: () => Date | undefined;
}

export interface IntakeLog {
  write: (name: string, line: string) => void;
}

function atomicWrite(file: string, content: string): void {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, file);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function readCounts(raw: unknown): RunCounts | undefined {
  if (!isRecord(raw)) return undefined;
  const counts = { ...NO_COUNTS };
  for (const name of Object.keys(NO_COUNTS) as (keyof RunCounts)[]) {
    const value = raw[name];
    if (!isCount(value)) return undefined;
    counts[name] = value;
  }
  return counts;
}

const isIso = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function readStatusFile(raw: unknown): RunStatus | undefined {
  if (!isRecord(raw)) return undefined;
  const { mode, startedAt, endedAt, running, exitCode, signal, timedOut, error, restarts, nextRunAt, backoff } = raw;
  const counts = readCounts(raw['counts']);
  if (
    (mode !== 'batch' && mode !== 'stream') ||
    !isIso(startedAt) ||
    typeof running !== 'boolean' ||
    typeof timedOut !== 'boolean' ||
    counts === undefined ||
    !isCount(restarts) ||
    !(exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode)))
  )
    return undefined;
  return {
    mode,
    startedAt,
    running,
    exitCode,
    timedOut,
    counts,
    restarts,
    ...(isIso(endedAt) ? { endedAt } : {}),
    ...(typeof signal === 'string' ? { signal: signal.slice(0, 20) } : {}),
    ...(typeof error === 'string' ? { error: plainLine(error).slice(0, 300) } : {}),
    ...(isIso(nextRunAt) ? { nextRunAt } : {}),
    ...(backoff === true ? { backoff } : {}),
  };
}

function readKeysFile(raw: unknown, identity: string): KeyState {
  if (!isRecord(raw) || raw['identity'] !== identity || !isRecord(raw['keys'])) return {};
  return Object.fromEntries(
    Object.entries(raw['keys']).flatMap(([key, entry]) =>
      isRecord(entry) && typeof entry['id'] === 'string' && isIso(entry['lastSeen'])
        ? [
            [
              key,
              { id: entry['id'], lastSeen: entry['lastSeen'], ...(entry['closing'] === true ? { closing: true } : {}) },
            ],
          ]
        : [],
    ),
  );
}

export function createIntakeFiles(dir: string = getPaths().intakeDir): IntakeFiles {
  const ensure = (): void => void mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (name: string, suffix: string): string => join(dir, `${name}${suffix}`);
  return {
    readKeys: (name, identity) => readKeysFile(readJson(file(name, '.keys.json')), identity),
    writeKeys(name, identity, keys) {
      ensure();
      atomicWrite(file(name, '.keys.json'), `${JSON.stringify({ identity, keys }, null, 2)}\n`);
    },
    readStatus: (name) => readStatusFile(readJson(file(name, '.status.json'))),
    writeStatus(name, status) {
      ensure();
      atomicWrite(file(name, '.status.json'), `${JSON.stringify(status, null, 2)}\n`);
    },
    removeScript(name) {
      rmSync(file(name, '.keys.json'), { force: true });
      rmSync(file(name, '.status.json'), { force: true });
    },
    acquireLock(name, pid, isAlive) {
      ensure();
      const path = file(name, '.lock');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          writeFileSync(path, `${pid}\n`, { mode: 0o600, flag: 'wx' });
          return { ok: true };
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        }
        let holder: number;
        try {
          holder = Number(readFileSync(path, 'utf8').trim());
        } catch {
          continue;
        }
        const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
        if (Number.isInteger(holder) && holder > 0 && holder !== pid && isAlive(holder) && age <= LOCK_STALE_MS)
          return { ok: false, pid: holder };
        rmSync(path, { force: true });
      }
      return { ok: false, pid: 0 };
    },
    releaseLock(name, pid) {
      const path = file(name, '.lock');
      try {
        if (Number(readFileSync(path, 'utf8').trim()) === pid) rmSync(path, { force: true });
      } catch {
        // Gone already.
      }
    },
    refreshLock(name, pid) {
      const path = file(name, '.lock');
      try {
        if (Number(readFileSync(path, 'utf8').trim()) === pid) utimesSync(path, new Date(), new Date());
      } catch {
        // Gone: the next acquire starts over.
      }
    },
    touchHeartbeat(at) {
      ensure();
      const path = join(dir, '.heartbeat');
      writeFileSync(path, '', { mode: 0o600 });
      utimesSync(path, at, at);
    },
    heartbeatAt() {
      try {
        return statSync(join(dir, '.heartbeat')).mtime;
      } catch {
        return undefined;
      }
    },
  };
}

export const LOG_MAX_BYTES = 1024 * 1024;
const LOG_LINE_CHARS = 2000;

/** The log of each script in `dir`: lines with the time, capped at `maxBytes` with one rotated copy. */
export function createIntakeLog(
  dir: string = getPaths().intakeLogDir,
  { maxBytes = LOG_MAX_BYTES, now = () => new Date() }: { maxBytes?: number; now?: () => Date } = {},
): IntakeLog {
  const sizes = new Map<string, number>();
  return {
    write(name, line) {
      const path = join(dir, `${name}.log`);
      const text = `${now().toISOString()} ${plainLine(line).slice(0, LOG_LINE_CHARS)}\n`;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        let size = sizes.get(name) ?? statSync(path, { throwIfNoEntry: false })?.size ?? 0;
        if (size + text.length > maxBytes) {
          renameSync(path, `${path}.1`);
          size = 0;
        }
        appendFileSync(path, text, { mode: 0o600 });
        sizes.set(name, size + text.length);
      } catch {
        // The log is a courtesy: the run goes on without it.
      }
    },
  };
}
