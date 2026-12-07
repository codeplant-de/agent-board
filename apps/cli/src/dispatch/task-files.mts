// What a task leaves on this machine after its runs: its log (logs.mts), its session record (sessions.mts) and its hand-over
// record (worker/handover.mts). The dispatcher lists them and drops those of finished tasks (see pruneTaskFiles in dispatch.mts).
//   <state dir>/logs/<task>.log
//   <state dir>/sessions/<task>
//   <state dir>/handover/<task>.json
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isSafeTaskId } from '@agent-board/shared';
import { getPaths } from '../config/config.mts';
import { requireTaskId } from '../task-id.mts';
import { HANDOVER_SUFFIX, handoverFile } from '../worker/handover.mts';
import { LOG_SUFFIX, logFile } from '../worker/logs.mts';
import { sessionFile } from '../worker/sessions.mts';

export type TaskFileKind = 'log' | 'session' | 'handover';

export interface TaskFile {
  kind: TaskFileKind;
  taskId: string;
  modifiedAt: Date;
}

export interface TaskFileStore {
  // Every log, session record and hand-over record here, of any task.
  list(): TaskFile[];
  remove(file: Pick<TaskFile, 'kind' | 'taskId'>): void;
}

export function createTaskFileStore(
  { logDir, sessionDir, handoverDir }: { logDir: string; sessionDir: string; handoverDir: string } = getPaths(),
): TaskFileStore {
  const path = ({ kind, taskId }: Pick<TaskFile, 'kind' | 'taskId'>): string => {
    requireTaskId(taskId);
    if (kind === 'handover') return handoverFile(handoverDir, taskId);
    return kind === 'log' ? logFile(logDir, taskId) : sessionFile(sessionDir, taskId);
  };
  // Only regular files named for a task: anything else in the directory is not ours to touch.
  const scan = (kind: TaskFileKind, dir: string, suffix: string): TaskFile[] => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      if (!name.endsWith(suffix)) return [];
      const taskId = name.slice(0, name.length - suffix.length);
      if (!isSafeTaskId(taskId)) return [];
      try {
        const stat = lstatSync(join(dir, name));
        return stat.isFile() ? [{ kind, taskId, modifiedAt: stat.mtime }] : [];
      } catch {
        return [];
      }
    });
  };
  return {
    list: () => [
      ...scan('log', logDir, LOG_SUFFIX),
      ...scan('session', sessionDir, ''),
      ...scan('handover', handoverDir, HANDOVER_SUFFIX),
    ],
    remove(file) {
      rmSync(path(file), { force: true });
    },
  };
}
