// The parts of a `claude` invocation that the worker builds the same way for a task's run and for its hand-over run.
import type { Task } from '@agent-board/shared';
import type { AgentConfig } from '../config/config.mts';
import { errorText } from '../output/text.mts';
import { ownLane } from '../task-rules.mts';
import { pickEnv } from './settings-env.mts';
import { buildInvocation, pluginPlaceholders } from './plan.mts';
import type { Invocation, InvocationPlan, RunPlan } from './plan.mts';
import type { WorkerDeps } from './worker.mts';

/** The roots of the plugins the agent's rules name, or why one cannot be resolved. */
export function pluginRootsOf(
  deps: Pick<WorkerDeps, 'pluginPath'>,
  restricted: AgentConfig | undefined,
): { ok: true; roots: Record<string, string> } | { ok: false; reason: string } {
  const roots: Record<string, string> = {};
  for (const name of restricted === undefined
    ? []
    : pluginPlaceholders([...restricted.allowedTools, ...restricted.disallowedTools])) {
    try {
      roots[name] = deps.pluginPath(name);
    } catch (error) {
      return { ok: false, reason: `Cannot resolve the ${name} plugin: ${errorText(error)}` };
    }
  }
  return { ok: true, roots };
}

/** The invocation of `run` for `task`; `hookCommand` is left out where nothing is to be reported from the run's tool calls. */
export function invocationOf(
  deps: Pick<WorkerDeps, 'config' | 'files' | 'home'>,
  input: { task: Task; run: RunPlan; pluginRoots: Record<string, string>; hookCommand?: string },
): InvocationPlan {
  const { config } = deps;
  const { task } = input;
  return buildInvocation({
    run: input.run,
    task,
    repos: config.repos,
    defaultCwd: config.defaultCwd,
    agents: config.agents,
    agentErrors: config.agentErrors,
    agentsPath: deps.files.agentsPath(task.id),
    laneCwd: config.lanes.find((lane) => lane.name === ownLane(task, config.lanes).name)?.cwd,
    home: deps.home,
    pluginRoots: input.pluginRoots,
    ...(input.hookCommand === undefined ? {} : { hookCommand: input.hookCommand }),
  });
}

// A restricted run's MCP servers come from the working directory's .mcp.json: it does not load the settings that switch them on.
// Read only once the directory is known to be a listed one.
export function addMcpServers(
  deps: Pick<WorkerDeps, 'mcpServers' | 'appendLog'>,
  input: { taskId: string; invocation: Invocation; restricted: AgentConfig | undefined },
): void {
  const { restricted, invocation } = input;
  if (restricted === undefined || restricted.mcpServers.length === 0) return;
  const servers = deps.mcpServers(invocation.cwd, restricted.mcpServers);
  if (servers.missing.length > 0)
    deps.appendLog(input.taskId, `not in the checkout's .mcp.json: ${servers.missing.join(', ')}`);
  if (Object.keys(servers.config.mcpServers).length > 0)
    invocation.args.push('--mcp-config', JSON.stringify(servers.config));
}

/**
 * The environment of the run, on top of the worker's own.
 * A restricted run loads only the user's settings; the tokens and endpoints it is allowed come from the working directory's.
 * Print mode kills background work 10 minutes after the last turn; 0 waits for it, and the heartbeat and stop handling still bound the run.
 * AGENT_BOARD_START_DIR: whose settings the run loaded; a check of `board wait` gets their `env` too.
 * AGENT_BOARD_RESTRICTED: set by this machine for an agent's run, so that `board wait --check` refuses in it.
 * AGENT_BOARD_RUN: the board's id of this run; the agent's `board` sends it with its calls for the task.
 */
export function envOf(
  deps: Pick<WorkerDeps, 'settingsEnv' | 'appendLog'>,
  input: { taskId: string; runId: string | undefined; restricted: AgentConfig | undefined; cwd: string },
): Record<string, string> {
  const { restricted } = input;
  const fixedEnv = {
    AGENT_BOARD_TASK: input.taskId,
    ...(input.runId === undefined ? {} : { AGENT_BOARD_RUN: input.runId }),
    ...(restricted === undefined ? {} : { AGENT_BOARD_RESTRICTED: '1' }),
    AGENT_BOARD_START_DIR: input.cwd,
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
  };
  if (restricted === undefined || restricted.env.length === 0) return fixedEnv;
  const picked = pickEnv(deps.settingsEnv(input.cwd), restricted.env);
  if (picked.missing.length > 0)
    deps.appendLog(input.taskId, `not in the checkout's settings: ${picked.missing.join(', ')}`);
  return { ...picked.env, ...fixedEnv };
}
