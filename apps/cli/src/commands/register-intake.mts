import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import { UsageError } from '../cli.mts';
import { getPaths } from '../config/config.mts';
import { createIntakeFiles } from '../intake/files.mts';
import { startScript } from '../intake/spawn.mts';
import { createStyle } from '../output/style.mts';
import { plainLine } from '../output/terminal.mts';
import { isProcessAlive } from '../worker/process.mts';
import { intakeAdd, intakeList, intakeRemove, intakeRows, intakeRun } from './intake.mts';
import type { IntakeAddFlags } from './intake.mts';
import { examples, paragraphs, SETUP } from './help-text.mts';
import type { ProgramShared } from './program-shared.mts';

export const interruptSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

export function registerIntakeCommand(shared: ProgramShared): void {
  const { program, options, env, contextOf, dryRunOption, jsonOption, notInRun, writeJson } = shared;
  jsonOption(
    dryRunOption(
      program
        .command('intake')
        .helpGroup(SETUP)
        .summary('list, add, remove or run the intake scripts that schedule tasks on this machine')
        .description(
          paragraphs(
            "An intake script is a program you write that prints one JSON line per item to schedule, such as a review request on GitHub. The intake unit (`board setup --enable` installs it) runs the scripts registered under `intakeScripts` in this machine's config.json, reads their lines and makes one task per key, as `board schedule --key` does; when an item disappears from the source it moves the task to Done if it still waits in Todo. The line format, the results and the closing rules are under Scripts in docs/usage.md.",
            'Without arguments (or with `list`), print each script: its name, `every <duration>` or `stream`, directory, last run (when, exit, what it did) and the next run, then its command; --json prints them as JSON. `add <name> (--every <duration> | --stream) [--timeout <duration>] [--dir <path>] [--no-close] [--replace] -- <command...>` registers a script: the command is the program and its arguments, run without a shell. A batch script (--every, at least 1m) runs on that interval and must end within --timeout (default 5m) or it is killed; a stream script is kept running and started again, after a pause that grows from 5 s to 5 min, when it exits. --dir (default: the current directory) is where the script runs and the directory its tasks are bound to; it must be a directory `board dirs` lists. --no-close keeps tasks open when their item disappears. A registered name is refused unless --replace.',
            "`rm <name>` unregisters a script and deletes the keys it remembered, so the tasks it made are no longer closed. `run <name>` runs a script once now, in the foreground, through the same code as the unit and prints each result; --dry-run runs the script, checks every line and prints what it would schedule or close, changing nothing. It takes the script's lock, so it refuses while the unit runs that script. A stream script runs until it exits or Ctrl-C. `add`, `rm` and `run` are not available inside a board run.",
            'The unit writes a log per script (`board logs intake:<name>`) and a status file; `board doctor` checks the scripts and the unit.',
          ),
        )
        .usage('[options] [list | add <name> -- <command...> | rm <name> | run <name>]')
        .argument('[action...]', 'list, add, rm or run, a script name and, for add, the command after --')
        .option('--every <duration>', 'add: run a batch script this often (10m, 1h; 1m at the least)')
        .option('--stream', 'add: keep the script running; it prints lines as items come')
        .option('--timeout <duration>', 'add: kill a batch run that takes longer (default 5m)')
        .option(
          '--dir <path>',
          'add: where the script runs and its tasks are bound to (default: the current directory)',
        )
        .option(
          '--close <mode>',
          'add: what happens to the task of an item that disappeared: todo moves one waiting in Todo to Done (default), open also stops and closes one that runs, waits or sits in Needs me',
        )
        .option('--no-close', 'add: do not move the task of an item that disappeared to Done')
        .option('--replace', 'add: replace a registered script of that name')
        .addHelpText(
          'after',
          examples(
            'board intake',
            'board intake list --json',
            'board intake add github-reviews --every 10m -- ~/.local/bin/github-reviews.sh acme/app=~/workspace/acme/app',
            'board intake add inbox --stream --dir ~/workspace/acme/app -- ~/bin/watch-inbox.sh',
            'board intake add reviews --every 10m --close open -- ~/bin/reviews.sh',
            'board intake add nightly --every 1d --timeout 30m --no-close -- ~/bin/nightly.sh',
            'board intake run github-reviews',
            'board intake run --dry-run github-reviews',
            'board intake rm github-reviews',
          ),
        ),
    ),
  ).action(async (words: string[], flags: IntakeAddFlags & { json?: boolean; dryRun?: boolean }, command: Command) => {
    const [action = 'list', name, ...rest] = words;
    if (action !== 'list' && action !== 'add' && action !== 'rm' && action !== 'run')
      throw new UsageError(`intake takes nothing, or list, add, rm or run: not "${plainLine(action).slice(0, 40)}"`);
    if (
      action !== 'add' &&
      (flags.every !== undefined ||
        flags.stream ||
        flags.timeout !== undefined ||
        flags.dir !== undefined ||
        flags.close !== undefined ||
        flags.replace)
    )
      throw new UsageError('--every, --stream, --timeout, --dir, --close, --no-close and --replace belong to add');
    if (action === 'list' && name !== undefined) throw new UsageError('board intake list takes no name');
    if ((action === 'rm' || action === 'run') && rest.length > 0)
      throw new UsageError(`board intake ${action} takes one name`);
    if (flags.json && action !== 'list') throw new UsageError('--json belongs to list');
    if (action !== 'list') notInRun(`board intake ${action} is not available inside a board run`);
    const paths = getPaths(env);
    const files = createIntakeFiles(paths.intakeDir);
    const now = options.now ?? (() => new Date());
    const dryRun =
      program.opts<{ dryRun?: boolean }>().dryRun === true || command.opts<{ dryRun?: boolean }>().dryRun === true;
    const base = {
      configFile: paths.configFile,
      cwd: options.cwd ?? realpathSync(process.cwd()),
      dryRun,
      print: shared.out,
      files,
      now,
    };
    if (action === 'list') {
      if (flags.json) return writeJson(intakeRows(base));
      return intakeList(base, createStyle(false).bold);
    }
    if (action === 'add') return intakeAdd(base, name, rest, flags);
    if (action === 'rm') return intakeRemove(base, name);
    const context = contextOf(command, { strictConfig: true });
    await intakeRun(
      {
        ...base,
        print: context.print,
        config: context.config,
        backend: context.backend,
        starter: startScript,
        env,
        pid: process.pid,
        isAlive: isProcessAlive,
        onInterrupt: (handler) => {
          for (const signal of interruptSignals) process.on(signal, handler);
          return () => {
            for (const signal of interruptSignals) process.off(signal, handler);
          };
        },
        every: (tick) => {
          const timer = setInterval(tick, 1000);
          return () => clearInterval(timer);
        },
        ...options.intake,
      },
      name,
    );
  });
}
