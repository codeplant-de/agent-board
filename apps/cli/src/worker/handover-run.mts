// The hand-over run: asks the agent of a parked task, in its own session while the prompt cache is still warm, for a summary its
// successor can start from (see docs/workers.md#hand-over-before-the-cache-expires). The dispatcher starts it as the task's worker
// unit with `kind: 'handover'` in the run file. It is not a run of the task: it claims nothing, posts no start note, uploads no
// transcript and hands the agent no message or watch event; those wait for the task's next real run.
import { handoverNoteText, logLine, StreamCondenser } from '@agent-board/shared';
import type { Task } from '@agent-board/shared';
import { isAllowedDir } from '../config/dirs.mts';
import { errorText } from '../output/text.mts';
import { agentFor, neverRun, removedIntakeProblem, unreadableForRun } from '../task-rules.mts';
import { contextTokensOf, resultTextOf } from './handover.mts';
import type { HandoverRecord } from './handover.mts';
import { addMcpServers, envOf, invocationOf, pluginRootsOf } from './invocation.mts';
import type { RunPlan, Supervision } from './plan.mts';
import { handoverRequestPrompt } from './prompts.mts';
import type { Watch } from './process.mts';
import type { WorkerDeps } from './worker.mts';

// The agent is to answer from what it knows, so a run that takes longer is stuck.
export const HANDOVER_LIMIT_MINUTES = 10;

/** Why the hand-over run no longer applies to the task as the board shows it now, or undefined when it does. */
function notApplicable(task: Task, record: HandoverRecord | undefined, ownSession: boolean): string | undefined {
  if (task.closed) return 'the task is closed';
  if (task.status !== 'needs-me' && task.status !== 'waiting') return `the task is ${task.status}`;
  if (record === undefined) return 'there is no record of the session';
  if (task.sessionId === null || record.sessionId !== task.sessionId.toLowerCase())
    return 'the task is in another session than the recorded one';
  if (!ownSession) return 'this machine did not start the task’s session';
  if (record.handover !== undefined || record.skipped !== undefined) return 'the session has a hand-over already';
  return undefined;
}

export async function runHandover(deps: WorkerDeps, taskId: string): Promise<void> {
  const { backend, config, files } = deps;
  const log = (text: string): void => deps.appendLog(taskId, text);
  // A hand-over that failed is not tried again for the session.
  const giveUp = (record: HandoverRecord, why: string): void => {
    log(`hand-over not written: ${why}`);
    deps.handovers.write(taskId, { ...record, skipped: 'the hand-over run failed' });
  };
  try {
    const task = await backend.getTask(taskId);
    const record = deps.handovers.read(taskId);
    const ownSession = task.sessionId !== null && deps.sessions.has(taskId, task.sessionId);
    const skip = notApplicable(task, record, ownSession);
    if (skip !== undefined || record === undefined) {
      log(`hand-over not written: ${skip ?? 'no record'}`);
      return;
    }
    const agent = agentFor(task, config);
    const refused =
      neverRun(task) ??
      removedIntakeProblem(task) ??
      (agent.kind === 'missing' ? agent.reason : undefined) ??
      (unreadableForRun(task).length > 0 ? 'its prompt or directory could not be decrypted' : undefined);
    if (refused !== undefined) {
      log(`hand-over not written: ${refused}`);
      return;
    }
    const restricted = agent.kind === 'found' ? agent.agent : undefined;
    const roots = pluginRootsOf(deps, restricted);
    if (!roots.ok) return giveUp(record, roots.reason);
    // The same invocation as a resume of the session (flags, rules, model, effort, agent lists): the cache is keyed by that prefix.
    const sessionId = record.sessionId;
    const run: RunPlan = { kind: 'resume', sessionId, prompt: handoverRequestPrompt(task.id) };
    const plan = invocationOf(deps, { task, run, pluginRoots: roots.roots });
    if (!plan.ok) return giveUp(record, plan.reason);
    const { invocation } = plan;
    if (!deps.dirExists(invocation.cwd) || !isAllowedDir(config.dirs, invocation.cwd, deps.realpath)) {
      log(`hand-over not written: the working directory ${invocation.cwd} is gone or not a listed directory`);
      return;
    }
    addMcpServers(deps, { taskId, invocation, restricted });
    if (plan.agents !== undefined) files.writeAgents(taskId, plan.agents.content);
    const env = envOf(deps, { taskId, runId: undefined, restricted, cwd: invocation.cwd });
    log(`hand-over: resuming session ${sessionId} for a summary`);

    const startedAt = deps.now();
    const condenser = new StreamCondenser(deps.now);
    let lastRequest: Pick<HandoverRecord, 'lastRequestAt' | 'contextTokens'> | undefined;
    let summary: string | undefined;
    const onLine = (line: string): string | undefined => {
      const contextTokens = contextTokensOf(line);
      if (contextTokens !== undefined) lastRequest = { lastRequestAt: deps.now(), contextTokens };
      summary = resultTextOf(line) ?? summary;
      const text = condenser.line(line).flatMap((event) => logLine(event) ?? []);
      return text.length > 0 ? text.join('\n') : undefined;
    };
    // No `start` and no `onTurnEnd`: nothing is handed to the agent, and its stdin closes after its first result.
    const watch: Watch = {
      everyMs: deps.watchEveryMs,
      spawned: (pgid) => files.writeProcessGroup(taskId, pgid),
      tick: async (): Promise<Supervision> =>
        deps.now().getTime() - startedAt.getTime() > HANDOVER_LIMIT_MINUTES * 60_000
          ? {
              kind: 'stop',
              why: 'ceiling',
              message: `Stopped after ${HANDOVER_LIMIT_MINUTES} minutes, the longest a hand-over run may take.`,
            }
          : { kind: 'continue' },
    };
    let result;
    try {
      result = await deps.run(invocation, taskId, env, watch, onLine);
    } catch (error) {
      return giveUp(record, errorText(error));
    }
    if (result.stopped) log(result.stopped.message);
    // The request the run made refreshed the session's cache, whether or not it said anything.
    const current: HandoverRecord = { ...record, ...lastRequest };
    if (result.exitCode !== 0 || summary === undefined) {
      const how = result.signal ? `killed by ${result.signal}` : `exit code ${result.exitCode}`;
      return giveUp(current, `${how}${summary === undefined ? ', no result text' : ''}`);
    }
    deps.handovers.write(taskId, { ...current, handover: { at: deps.now(), summary } });
    log(`hand-over written (${summary.length} characters)`);
    await backend.addNote(taskId, handoverNoteText(summary)).catch((error: unknown) => {
      log(`could not add the hand-over note: ${errorText(error)}`);
    });
  } finally {
    files.clear(taskId);
  }
}
