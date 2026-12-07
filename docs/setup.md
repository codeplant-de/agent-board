# Setting up a machine

Installing the `board` CLI, configuring it, and upgrading.

## Install

The `board` command and the worker (`dispatch`, `listen`, `worker`) are one program. A released build is a single binary per platform (Linux x64 and arm64, macOS arm64) and needs no Node.

A worker machine needs:

- `claude` and `gh`, both logged in.
- On Linux: systemd, `flock`, `systemd-run` and `timeout` from coreutils.
- On macOS: `lockf`, which ships with it. See [macOS](#macos).

A machine that only uses the board, without running tasks, needs just `board init`.

### From a release

Set up encryption in the browser first (see [Encryption](encryption.md#encryption)). On the board's **Settings › Machines** page, create a token for this machine and copy your data key. Then:

```sh
gh release download --repo codeplant-de/agent-board --pattern install.sh -O - | sh
board init
board setup --enable
board doctor
```

#### install.sh

`install.sh` downloads the newest `cli-v*` release for this platform, checks it against `SHA256SUMS` and installs it as `~/.local/bin/board`. `BOARD_INSTALL_DIR` chooses another directory.

The checksum catches a broken or partial download. It is not a signature. Anyone who can write releases of this repository can replace the binary and `SHA256SUMS` together, so the trust is in who has write access to the repository.

#### board init

`board init` asks for four things: the board's URL, the machine token, the data key and the machine name. It does not show the token or the data key as you type. At each prompt, paste one line: the bare value, or the `AGENT_BOARD_TOKEN=…` or `AGENT_BOARD_DATA_KEY=…` line as Settings › Machines offers it.

It writes three files into `~/.config/agent-board`:

| File          | Contents                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `web.json`    | The board's URL.                                                                                                                      |
| `env`         | The token and the data key, mode 600. The CLI refuses a file with any other mode.                                                     |
| `config.json` | Written only if missing, from `apps/cli/config.example.json`: one `general` lane, the default, and no `repos`. See [Config](#config). |

`env` holds two lines, `AGENT_BOARD_TOKEN=abm_...` and `AGENT_BOARD_DATA_KEY=abk1_...`. The data key is the same on every machine and never leaves your machines and browser. The CLI refuses to start without it, with a different key than the board's, or before the board has a key. `board doctor` checks all three.

`board init` keeps a file that exists. With `--force` it copies the file to `<name>.bak-<timestamp>` first, replaces it, and keeps the secrets you do not give again. An `env` that has a token but no data key is completed without `--force`: `board init` asks for the missing value only.

For a script, pass everything as flags:

```sh
board init --url https://board.codeplant.de --token-file <file> --data-key-file <file> --machine <name>
```

A secret never goes on the command line. A file given with `--token-file` or `--data-key-file` can hold both lines, and one of the two can be `/dev/stdin`.

#### board setup

`board setup` writes five unit files into `~/.config/systemd/user` as copies and reloads systemd:

| Unit                                        | What it does                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `agent-board-dispatch.service` and `.timer` | A dispatch tick every 2 minutes, run under `flock`.                                             |
| `agent-board-listen.service`                | The listener. It holds a stream to the board and starts a dispatch tick when something changes. |
| `agent-board-watch.service`                 | Polls the [watches](usage.md#waiting) of this machine's tasks. Always restarted.                |
| `agent-board-intake-scripts.service`        | Runs the [intake scripts](usage.md#intake-scripts) of `config.json`. Always restarted.          |

`--enable` also enables and starts the timer, the listener, the watch unit and the intake unit. `--print` only shows the units. Setup also removes the intake timer and service that an earlier version installed, and says so.

The units run the installed binary as `<board> internal dispatch`. Run `board setup` again after moving the binary.

User units only run while you are logged in. For runs after logout, run `loginctl enable-linger $USER`.

#### The listener and the timer

The listener runs a dispatch tick about a second after a new task, an answer or a drag to Todo. It also starts a tick when something is due that no event announces: a delayed task, the end of a wait, a check, or taking back a borrowed slot. Each tick leaves the next such time in the run directory (see [How it decides](workers.md#how-it-decides)).

The 2-minute timer is the fallback. It covers the stale sweep, an event missed while the stream was down, and a listener that is down.

A tick the listener starts runs under the same lock as the timer's and is stopped after 110 s, as the timer's is.

Logs: `board logs` shows the end of the four units together, `board logs listen -f` follows one, `board logs intake:<script>` shows an intake script's log, and `board logs <task id>` shows a task's log file. `--since "1 hour ago"` limits the units to a time. `board restart` restarts the timer, the listener, the watch unit and the intake unit (or the ones named); running workers are not stopped. The same by hand:

```sh
journalctl --user -u agent-board-dispatch
journalctl --user -u agent-board-listen
journalctl --user -u agent-board-watch
journalctl --user -u agent-board-intake-scripts
```

#### board doctor

`board doctor` checks the whole machine: config, token, data key, the server and its API range, the worker tools and the units. From a checkout it also checks Node.

A key in `config.json` that the CLI does not read is a warning that names the nearest known key. That covers a typo such as `inactivityMinuts` and a key a newer version dropped. The warning appears in `board doctor` and as a `WARN config.json:` line at the start of every dispatch tick. It never stops the machine, and the setting keeps its default.

`board completion bash|zsh|fish` prints a shell completion script. See the [CLI reference](cli.md).

### From a checkout (development)

You need Node 24+, pnpm, and for a worker the tools above.

1. Run `pnpm install` in the repository. The CLI imports its dependencies and `@agent-board/shared` from the workspace, so repeat this after each pull.
2. Run `apps/cli/install.sh`. It links `board` into `~/.local/bin`, links `apps/cli/bin/.node` to a Node 24+ binary, and runs `board setup`. `NODE=` chooses the binary. It must be a real binary, not a mise shim, because a shim does not resolve a version outside a project directory.
3. Continue with `board init` and `board doctor` as above.
4. Enable the units with `board setup --enable`. `apps/cli/install.sh --enable` does steps 2 and 4 in one.

The units then run `<node> <checkout>/apps/cli/src/main.mts internal dispatch`, with the Node that ran `board setup`. Run `install.sh` or `board setup` again after moving the checkout or upgrading Node. `board doctor` flags a unit whose Node or checkout has gone.

To build the binaries, run `apps/cli/build.sh`. It needs Bun, pinned in `mise.toml`, and writes them into `apps/cli/dist` with a `SHA256SUMS`. `pnpm --filter @agent-board/cli test:binary` builds one for this host and runs it the way a worker machine would. [Releasing the CLI](development.md#releasing-the-cli) describes how a release is published.

### macOS

A Mac runs the worker the way a Linux machine does, with launchd in place of systemd and detached processes in place of transient units. The install is the same: `install.sh`, `board init`, `board setup --enable`, `board doctor`.

The released binary is built for Apple silicon (arm64). An Intel Mac runs the CLI from a checkout.

`board setup` writes four launch agents into `~/Library/LaunchAgents` as copies (mode 644). With `--enable` it loads them with `launchctl bootout` and `launchctl bootstrap gui/<uid>`.

| Agent                                     | What it does                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `de.codeplant.agent-board.dispatch`       | A dispatch tick every 120 s and at load, run as `lockf -s -t 0 <run dir>/agent-board-dispatch.lock <board> internal dispatch`. Exit 75 means another tick holds the lock, which is not a failure. |
| `de.codeplant.agent-board.listen`         | The listener, kept alive and restarted every 10 s at the soonest. `ExitTimeOut` 130 s lets a stop wait for a running tick.                                                                        |
| `de.codeplant.agent-board.watch`          | The watch unit (`board internal watch`), kept alive and restarted every 5 s at the soonest.                                                                                                       |
| `de.codeplant.agent-board.intake-scripts` | The intake unit (`board internal intake-scripts`), kept alive and restarted every 5 s at the soonest. `ExitTimeOut` 30 s lets a stop end the scripts.                                             |

All four set `AbandonProcessGroup`, so launchd never kills a worker the job started.

A plist expands nothing, and launchd's own default `PATH` has only `/usr/bin:/bin:/usr/sbin:/sbin`. So setup writes out a `PATH` of `~/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, where Homebrew and the installer put `claude`, `gh` and `node`.

Setup passes on `AGENT_BOARD_CONFIG_DIR`, `AGENT_BOARD_STATE_DIR`, `AGENT_BOARD_RUN_DIR`, `XDG_STATE_HOME` and `XDG_RUNTIME_DIR` when the shell that ran it sets them. Run `board setup` again after moving the binary.

```sh
board setup --print                                              # show the agents, change nothing
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/de.codeplant.agent-board.listen.plist     # enable (setup --enable does both)
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/de.codeplant.agent-board.dispatch.plist
launchctl bootout gui/$(id -u)/de.codeplant.agent-board.listen   # disable (dispatch the same way)
launchctl kickstart -k gui/$(id -u)/de.codeplant.agent-board.listen   # restart the listener (board restart and board self-update do it for you)
launchctl print gui/$(id -u)/de.codeplant.agent-board.listen     # state, last exit code, the program it runs
```

#### Logs

launchd writes each agent's output to `~/.local/state/agent-board/logs/launchd.<agent>.log`, next to the task logs. `AGENT_BOARD_STATE_DIR` or `XDG_STATE_HOME` moves them. They are not rotated. `board logs [dispatch|listen|watch] [-f]` runs `tail` on them; `--since` is not available there.

#### Runs

A run is a detached `board internal worker <task>` process in its own session, not a transient unit.

- The run directory is `~/.local/state/agent-board/run` (mode 700). `XDG_RUNTIME_DIR` or `AGENT_BOARD_RUN_DIR` override it. It holds each run's `<task>.pid` and the agent's process group (`<task>.agent`).
- Nothing clears the run directory at reboot. The dispatcher trusts a `.pid` only when the pid is alive and its command line ends in `internal worker <task>`, and removes a stale one.
- A stop signals the worker's process group and the agent's with SIGTERM, then SIGKILL after 10 s. The worker also ends the agent's group when the run ends.
- A process that a run started in a session of its own (a daemon, `setsid`) is not reached. macOS has no cgroup to clean up after a run as Linux does.

#### Where checkouts can be

A background job may not read `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive (`~/Library/Mobile Documents`) without your consent, and nobody is there to give it. Keep checkouts, `dirs`, `defaultCwd` and lane `cwd`s elsewhere, such as `~/code`. `board doctor` warns about a path under them.

Do not rely on Full Disk Access as a way out. macOS may attribute a background job's access to a binary other than `board`. The dispatch agent's program is `/usr/bin/lockf`, which then starts `board`, so a grant to `board` alone may not cover runs the timer starts.

#### Sleep

A sleeping Mac runs nothing. While a run goes on, the worker holds `caffeinate -i`, which turns idle sleep off. Closing the lid or a low battery still sleeps the machine.

After a sleep, the worker's 15-second check sees the clock jump and starts the idle time over, so a night's sleep does not count as hours without a tool call. The next dispatch tick sees a gap of more than 10 minutes since the last one and does not count quiet time against the runs either. The 6-hour limit counts wall-clock time, sleep included.

#### Login

The agents are in your `gui` domain, so they run only while you are logged in. A locked screen is fine. `claude` and `gh` keep their credentials in the login keychain, which is only open in that session.

On macOS 13 and later, System Settings, General, Login Items lets you switch background items off, which unloads the agents. `board doctor` reports an agent that launchd has not loaded.

#### Self-update

`board self-update` replaces the binary by a rename, because a write in place would invalidate the code signature of a running file. It restarts the listener with `launchctl kickstart -k` when launchd has it loaded.

## Upgrading

The CLI checks the server's API range once per process (see [Version handshake](machine-api.md#version-handshake)). Two kinds of change follow from that:

- **An additive change** adds a [feature](machine-api.md#features) name and no version number: a new command, a new optional field. Deploy the server and release the CLI in any order. An older CLI keeps working, and a command that needs a feature the server lacks refuses with a message that says so. A CLI that is newer than the server skips its dispatch ticks quietly until the server catches up.
- **A change that raises `MIN_CLIENT`** makes the server refuse older CLIs. The server and every machine's CLI update together, in the order under [A raised MIN_CLIENT](#a-raised-min_client). A machine left on an older CLI fails each dispatch tick with a version error until it is updated.

Every note below is additive unless it says otherwise. After updating the CLI on a machine, restart its listener (see [Restarting the listener](#restarting-the-listener)).

### A raised MIN_CLIENT

For a change that raises `MIN_CLIENT`, in this order:

1. Stop the dispatch timer and the listener on every worker machine: `systemctl --user stop agent-board-dispatch.timer agent-board-listen.service`.
2. Take a dump of the database. It is your way back if a migration has to be undone.
3. Deploy or restart the server. Migrations run on start.
4. Wait for the CLI release. Once the change is on `main`, CI publishes `cli-v<version>` before it builds the images, so `board self-update` has something to fetch before any machine is switched. `board self-update --check` on a machine shows it.
5. Update the CLI on each machine, then run `board doctor`.
   - A release binary: `board self-update`. It needs `gh`.
   - A checkout: `git pull`, `pnpm install` and `apps/cli/install.sh`. A checkout that only pulls cannot resolve new dependencies, and then `board`, dispatch and every run's hook fail.
   - Run `board setup` once if an older version wrote the units.
6. Start the timer and the listener again: `systemctl --user start agent-board-dispatch.timer agent-board-listen.service`.

CI fails a pull request, and a push to `main`, that raises `MIN_CLIENT` without a CLI version above the newest `cli-v*` tag.

### Restarting the listener

The listener is one process that keeps the code it started with, across reconnects. It needs a restart to run a new CLI.

- `board self-update` restarts it after it replaced the binary, and prints a line saying so.
- `board setup` restarts it when it wrote a changed unit file. It uses `systemctl --user try-restart`, which leaves a stopped listener alone.
- After a plain `git pull` in a checkout, run `board restart` (or `board restart listen watch intake-scripts`; on Linux that is `systemctl --user restart agent-board-listen agent-board-watch agent-board-intake-scripts`).

Stopping the listener waits for a dispatch tick that is running. The unit's `TimeoutStopSec` is 130 s: a tick's 110 s limit, its 10 s grace and a margin.

The listener checks the API range each time it connects. When the server no longer serves this CLI, the listener logs that and exits, and systemd restarts it every 10 seconds until the CLI matches. When the server is older than the CLI, the listener logs that once and keeps reconnecting with its usual backoff.

### Hand-over before the prompt cache expires (CLI 0.39.0)

A new board setting, `handover`, a new server feature, `task.continue-from`, and a migration that adds the clear column `task.continue_from`. No version number is raised, and nothing changes until you set `handover` for a machine (see [handover](#handover)).

Update the server first, then the CLI on each machine, and set `handover` only after every CLI that applies the machine's settings is 0.39.0 or newer. An older CLI ignores the key with a warning on every tick, so it neither writes hand-overs nor starts fresh from one, and `board config set` on it refuses to save over the document. A hand-over is an ordinary agent comment on the wire, so older CLIs and `board show` read it as one.

The per-task choice (**Start fresh from hand-over**, **Resume session instead**) is the task's `continueFrom` field. An older CLI ignores it and resumes.

### Machine settings on the board (CLI 0.38.0)

**This raises `MIN_CLIENT`**, from 9 to 10 (`API_VERSION` is 10 too, and a CLI at 0.38.0 needs a server at 10: `MIN_SERVER` is 10). The server and every machine's CLI update together, in the order under [A raised MIN_CLIENT](#a-raised-min_client). `LEGACY_CONTRACT` stays 9. A new server feature, `machine.settings`: the tuning of each machine (`lanes`, `pauseAfterMinutes`, `inactivityMinutes`, `maxRunHours`, `usageLimits` and the labels of its directories) lives on the board, in a sealed document per machine, and `config.json` keeps the rest (see [Machine settings on the board](#machine-settings-on-the-board)). A migration adds the table `machine_settings`, and a CLI before this release would read its tuning keys from the file and silently ignore the board, which is why older CLIs are refused.

- **The gap.** Machines are refused between the server deploy and the CLI release. CI publishes the release before it builds the images, so keep the window short: update the server, check `board self-update --check` on a machine, then update. A machine on `autoUpdate: incompatible` (the default) or `always` fetches the new CLI itself on its next tick once it is refused; a machine on `never` needs `board self-update`. Restart the listener afterwards (see [Restarting the listener](#restarting-the-listener)).
- **The first tick imports the machine's tuning keys.** It saves them as settings v1 on the board and takes them out of `config.json`, which it keeps as `config.json.pre-settings`. A lane's `cwd` becomes the `lane` setting of a listed directory (an entry is added for a path below a listed directory), or is dropped with a warning from `board doctor` when no listed directory covers it. Check `board config` and `board dirs` on each machine afterwards. If settings for the machine were saved first, the board's document wins and the file's keys are left alone.
- **After the update the board is the one place for them.** A tuning key left in `config.json`, or a `label` in a `dirs` entry, is ignored with a warning on every tick, and `board doctor` fails on it. Change them with `board config set` and `board dirs set <path> label`, which save to the board, or in the browser under Settings › Machines (see [Machine settings in the browser](usage.md#machine-settings-in-the-browser)).
- **A lane's `cwd` is gone.** Use the `lane` setting of a directory: `board dirs set lane reviews ~/workspace/acme/app`.
- **The machine reports more to the board.** Its catalogue gains the settings version it applied (and why a newer one was refused), `autoUpdate` and why an agent cannot be used, and its directory list gains each entry's `default` and `lane`. Neither carries `repo`, `ciIgnore` or an agent's definition. An older browser ignores the new fields.
- Export and import of your data carry the new table.

### A JSON Schema for config.json

The CLI alone changes. `board config schema --write` saves `config.schema.json` beside `config.json` and adds a `"$schema"` key to it, and `board init` does the same for a new config (see [Config](#config)). A CLI from before this release does not know the key: `board doctor` warns about an unknown key `$schema`, and the dispatcher logs that warning every tick. Update every CLI that reads the file before you run `board config schema --write` or a new `board init`. No version number is raised.

### Intake examples for your own PRs, and a stricter github-reviews

Two new examples, `github-merge-ready.sh` and `github-feedback.sh`, turn your own PRs into intake lines (see [Merge-ready and feedback on your own PRs](usage.md#merge-ready-and-feedback-on-your-own-prs)). They need the `group` field of a script line (server feature `task.group`, see below) and are meant for `--close todo`, the default. `github-reviews.sh` now checks the review request live (it must still name you or a team of yours, and be at least 10 minutes old), and is meant for `--close open`, which needs the server feature `task.close` and a CLI that has `board intake add --close` (see [Closing modes of intake](#closing-modes-of-intake-cli-0370) below). Update the server first. No version number is raised by the examples themselves.

**Moving from the timer scripts that scheduled themselves.** If you ran `github-merge-ready.sh` or `github-feedback.sh` from a timer of your own, do this on each machine:

1. Disable the old timer: `systemctl --user disable --now <name>.timer`, then delete its unit files and run `systemctl --user daemon-reload`.
2. Replace each script with the new one: `board example github-merge-ready.sh > ~/.local/bin/github-merge-ready.sh`, and the same for `github-feedback.sh`.
3. Register them as in [Merge-ready and feedback on your own PRs](usage.md#merge-ready-and-feedback-on-your-own-prs), with the arguments the timers gave. The old scripts' own settings carry over as environment: set `FEEDBACK_COMMAND` and `MERGE_READY_COMMAND` to the skill invocations they had hard-wired (the feedback prompt then keeps the worktree and `board ask` sentences after the command) (give the timer's environment to `systemctl --user edit agent-board-intake-scripts`, or wrap the script in a small shell file that exports them).
4. Delete the old state files in `~/.local/state/agent-board`: `github-merge-ready.tsv` and `github-feedback.tsv`.

The keys keep their prefixes, `merge-ready:` and `pr-feedback:`, so the tasks that exist keep deduping. The intake unit starts with no remembered tasks, though: it learns a task's id only when it schedules the key again. A Todo task of a PR that stops needing work before the first intake run is not closed by it. Close such a task by hand (`board move <task> done`).

To move an existing `github-reviews` registration to the stricter closing, run `board intake add github-reviews --replace --every 10m --close open -- <the same command>`. With the same command and directory the remembered keys stay.

### Closing modes of intake (CLI 0.37.0)

A new server feature, `task.close`, a new `close` value for intake scripts and the flag `board intake add --close <todo|open>`. In `config.json`, `intakeScripts.<name>.close` takes `true` (the same as `"todo"`, today's behaviour), `false`, `"todo"` or `"open"`. A migration adds a column to `task`. Nothing changes for the scripts and tasks you have, and `MIN_CLIENT` stays where it is.

Update the server first. A server without `task.close` makes mode `open` close only what mode `todo` closes, and the unit says so once per run. An older CLI refuses a config with `"close": "open"`, so set it only after every CLI that reads the file is updated. `board intake list` and `board intake list --json` show the mode (`"close": "todo"` where it said `true`).

### Concurrency groups (CLI 0.36.0)

A new server feature, `task.group`, and a new migration (`task.group_index`). Tasks that name the same group never run at the same time; see [Groups](usage.md#groups). Update the server first. A server without `task.group` makes `board schedule --group` and `board add --group` refuse with "the board server does not support concurrency groups yet; update the board server", and a script line with a `group` field fails for that line alone (counted and logged as `failed`).

An older CLI keeps working. It does not know `group`, but it reads `held` and skips a held task, so its dispatcher respects the groups of tasks made by newer CLIs. It cannot show why: it says "waits for a free slot of its schedule" even for a hold by a group.

### Titles you can rename, and agent-written titles (CLI 0.35.0)

A new server feature, `task.title`. You can rename a task in any state from its page, or with `board task <task> set title` and `unset title`. A task you leave unnamed gets a title from the worker after its run's first turn (see [Titles](usage.md#titles)). A migration adds `title_set` and the sealed `agent_title` to `task`. Every task you have counts as named, so nothing gets renamed, and no version number is raised.

Update the server first. A server without `task.title` makes `set title` and `unset title` refuse with "the board server does not support renaming a task and agent-written titles yet; update the board server". A machine on an older CLI never writes a title, so its unnamed tasks keep the prompt's first line until a newer machine runs them. The new `titlePrompt` key is refused by an older CLI, so set it only after every CLI on the machine is updated.

### Intake scripts (CLI 0.34.0)

The CLI alone changes. A new `intakeScripts` key in `config.json`, the `board intake` command, and a new unit, `agent-board-intake-scripts` (a launchd agent on macOS), that runs the registered scripts (see [Intake scripts](usage.md#intake-scripts) and [The intake unit](workers.md#the-intake-unit)). The `github-reviews.sh` example now prints lines for it and keeps no state. Its lines carry `"supersede": true`, the line form of the `--supersede` flag the CLI 0.33.0 script passed. The server and the contract stay as they are, and no version number is raised.

Run `board setup --enable` once on each machine that should run intake scripts. It writes the new unit and starts it. `board restart` and `board self-update` restart it from then on.

**Moving from the `github-reviews` timer.** Do this on each machine that ran the earlier script:

1. Stop the timer and delete its files: `systemctl --user disable --now github-reviews.timer`, then delete `github-reviews.timer` and `github-reviews.service` from `~/.config/systemd/user` and run `systemctl --user daemon-reload`.
2. Replace the script with the new one: `board example github-reviews.sh > ~/.local/bin/github-reviews.sh`.
3. Register it: `board intake add github-reviews --every 10m -- ~/.local/bin/github-reviews.sh acme/app=~/workspace/acme/app`, with the same arguments the timer gave it.
4. Delete the old state file, `~/.local/state/agent-board/github-reviews.tsv`.

The keys are unchanged, so the tasks that exist keep deduping, and a PR whose head did not move is not reviewed again. The new state starts empty: a Todo task that is in the old file, for a PR that stops asking for your review before the first intake run, is not known to it. Close such a task by hand (`board move <task> done`). The tasks of the PRs that the first run lists are remembered from then on.

If an `intake` key is still in `config.json`, delete it: `board doctor` fails on it.

### `board watch --ci --ignore` and `ciIgnore` (CLI 0.31.0)

The CLI alone changes: `--ignore <pattern>` on `board watch --ci`, and the `ciIgnore` setting of a `dirs` entry (see [dirs](#dirs) and [CI](usage.md#sources)). The server and the contract stay as they are, and the patterns are never sent to the board. Update machines in any order.

- A watch with ignore patterns is a watch file with one more key. A watch unit that still runs the older CLI reads it and ignores the key, so its `--ci` watch counts the ignored checks again, and it writes the watch back without the key. Restart the unit after updating a checkout install: `board restart watch`. `board self-update` restarts it.
- An older CLI refuses a config that has `ciIgnore`: `parseConfig` throws `has no setting "ciIgnore"`, and every command that reads the config stops with that error. That includes each dispatch tick (the timer's and the ones the listener starts), every worker, `board watch`, `board dirs` and `board doctor`, so a machine with a stale CLI stops dispatching. The listener and the watch unit themselves do not read config.json, so they keep running, but the ticks the listener starts fail. Add `ciIgnore` only after every CLI on the machine runs the new version: `board self-update`, or on a checkout install `git pull`, `pnpm install` and `board restart`.
- `--ignore` alone needs no config change.

### A task names its effort (CLI 0.32.0)

A new server feature, `task.effort`. A task and a schedule take an effort level (`low`, `medium`, `high`, `xhigh` or `max`) that the worker passes to `claude` as `--effort`. `board schedule --effort`, `board schedules edit --effort` and `board task <task> set effort` set it, and the New task form, the task page and the schedule editor have an **Effort** select (see [Effort](usage.md#effort)). A migration adds an `effort` column to `task` and `schedule`. Nothing changes for the tasks you have, and no version number is raised.

Update the server first. A server without `task.effort` makes the flags refuse with "the board server does not support choosing an effort level yet; update the board server", and nothing else changes. A machine on an older CLI ignores the field and runs every task at claude's default effort.

### Agents on the board (CLI 0.32.0)

A new server feature, `agents.shared`: `board agents push` puts an agent on the board, and every machine applies it on its next tick (see [Agents on the board](workers.md#agents-on-the-board)). A migration adds the table `shared_agents`. No version number is raised.

Update the server first; against an older one `push` and `rm --board` refuse with "the board server does not support … yet". Then update the CLI on each machine that should run board agents.

- A machine on an older CLI ignores the board's agents and runs only its own. A task that names a board agent waits in Todo for a machine that has it.
- The first apply on a machine moves its own definition of each board name (an `agents/` file or a `config.json` entry) to `agents.replaced/`. Push one agent at a time and check `board agents` on the other machines.
- Read the accepted limit under [Agents on the board](workers.md#agents-on-the-board) before you push: a run that reads the data key can push a definition every machine applies.

### A new version supersedes a keyed task (CLI 0.33.0)

A new server feature, `task.supersede`, and the flag `board schedule --supersede` (with `--key` and `--version`). A differing version then also replaces the work of a task in Todo, Waiting or Running, where it used to be `exists (busy)`. A migration adds two columns to `task`. Nothing changes for the tasks you have, and `MIN_CLIENT` stays where it is (see [Scripts](usage.md#scripts)).

Update the server first. A server without `task.supersede` makes the flag refuse with "the board server does not support superseding yet; update the board server", and nothing else changes. The example `github-reviews.sh` passes the flag, so update the server before you update that script.

### Changing every setting of a schedule (CLI 0.30.0)

A new server feature, `schedule.update`. `board schedules edit` takes the settings of the Edit schedule dialog as flags: `--priority`, `--model`, `--lane`, `--auto-done`, `--agent`, `--dir`, the repeat (`--every`, `--cron`, `--after` with `--delay`), the first run (`--in`, `--at`), the end (`--times`, `--until`, `--forever`) and `--max-concurrent` (see [Managing schedules](usage.md#repeating-schedules)). The text became optional. Nothing changes in the database, and no version number is raised.

`--lane` also needs `task.lane`. Update the server first. A server without `schedule.update` makes a setting flag refuse with "the board server does not support changing every setting of a schedule yet; update the board server", and nothing else changes: a title or prompt alone still works with `prompt.edit`. A machine on an older CLI has no such flags and runs everything as before.

### A task names its lane

A new server feature, `task.lane`. A task and a schedule take a lane, and a task no longer gets its lane from the skill its prompt starts with. `board schedule --lane`, `board add --lane` and `board task <task> set lane` set it, and the New task form, the task page and the schedule editor have a **Lane** select (see [Lane](usage.md#lane)). A migration adds a `requested_lane` column to `task` and `schedule`. Nothing changes for the tasks you have, and no version number is raised.

Update the server first. A server without `task.lane` makes the flags refuse with "the board server does not support choosing the lane a task runs in yet; update the board server", and nothing else changes.

**Rewrite `lanes` in `config.json`.** Mark one lane `"default": true` and drop the `skills` lists: the lane for every task that names none, or one this machine lacks. Before:

```json
"lanes": {
  "reviews": { "skills": ["review-pr"], "slots": 2 },
  "general": { "skills": ["*"], "slots": 3 }
}
```

After:

```json
"lanes": {
  "reviews": { "slots": 2 },
  "general": { "slots": 3, "default": true }
}
```

A config with `skills` keeps loading for this release: the `skills` lists are ignored, and the lane whose list had `*` is the default (the first lane when none had it). `board doctor` and the dispatch log warn about each one. A config that marks no lane takes the first lane as the default, and one with two marked is refused. To move the mark, run `board config set lanes.general.default false`, then `board config set lanes.reviews.default true`.

**Pass `--lane` from scripts.** A task that used to land in `reviews` because its prompt began with `/review-pr` now lands in the default lane, since a prompt picks nothing. Add `--lane reviews` to the `board schedule` calls of your scripts. The `github-reviews.sh` example does, with `BOARD_LANE` to change the name; run `board example github-reviews.sh` for the new copy. A task that is already on the board has no lane either, and `board task <task> set lane reviews` sets one.

- A machine on an older CLI ignores the field: its tasks keep their lane from their skill, and its config keeps working.
- A newer CLI on a server without `task.lane` runs every task in the default lane of the machine.
- Restart the listener after updating (see [Restarting the listener](#restarting-the-listener)); it keeps the old dispatch code until then.

### Schedule rules and limits (CLI 0.29.0)

Four new server features: `schedule.crons`, `schedule.max-concurrent`, `schedule.after` and `task.held`. `board schedule` takes `--cron` several times, `--max-concurrent <n>` and `--after <schedule> [--delay <dur>]` (see [Repeating schedules](usage.md#repeating-schedules)). A migration adds columns to `schedule` and `task`. Nothing changes for the schedules you have, and no version number is raised.

Update the server first. A server without the feature makes the flag refuse with "the board server does not support … yet", and nothing else changes.

- A machine on an older CLI does not see a schedule that runs after another: `board schedules` leaves it out there. Its tasks run on any worker.
- An older worker does not know that a task waits for a free slot of its schedule. It tries to claim the task, the board refuses, and it moves on, so the limit holds.

### Editing a prompt (CLI 0.28.0)

A new server feature, `prompt.edit`. `board task <task> set prompt` and `board schedules edit` change the prompt of a task that has not started and of a schedule, as the task page and the Schedules page do (see [Editing the prompt](usage.md#editing-the-prompt)). Nothing changes in the database, and no version number is raised.

Update the server first. A server without `prompt.edit` makes both commands refuse with "the board server does not support editing a prompt yet; update the board server", and nothing else changes. A machine on an older CLI has no such command and runs everything as before.

- `board doctor` warns about a server without `prompt.edit`.

### Forking a task (CLI 0.25.0)

A new server feature, `task.fork`. On the task page, **Fork** makes a new task that continues a copy of the task's Claude session (see [Forking a task](usage.md#forking-a-task)). A migration adds the column `fork_of` to `task`. Nothing changes for a task that is not a fork, and no version number is raised.

Update every machine that runs tasks before you fork, in any order against the server. A CLI that does not know forks cannot open the prompt of one, because the prompt is sealed under a context that includes the parent's id (see [Forks](encryption.md#forks)). Its dispatcher logs `SKIP <id> cannot decrypt its input` and the task stays in Todo until the CLI is updated. It never runs the fork as a plain task. The board does not know which CLI a machine runs, so it does not stop you from forking a task of such a machine.

- The fork runs on the machine of its parent, so only that machine needs the update.
- `board task <id>` shows `fork of` for a fork.
- `board doctor` warns about a server without `task.fork`. Such a server has no Fork button either.

### `board watch --pr-merged` (CLI 0.24.0)

A new watch source: one event when a pull request is merged or closed (see [Sources](usage.md#sources)). Nothing changes on the server, and no feature name is added.

- The watch unit polls it, so restart the unit after updating the CLI on a checkout install: `board restart watch`. `board self-update` restarts it. A unit that still runs the older CLI skips the watch file with a warning in its log until then.
- On the board, the watch shows as `merge of #<n>` once the web app is the version that knows the `pr-merged` kind. An older one leaves the entry out of the list and shows the task's other watches.
- The shipped `reviewer` agent's allow list is unchanged. An agent that should wait for a merge needs `Bash(board watch * --pr-merged)` and `Bash(board watch * --pr-merged *)` in its `allowedTools`.

### Stream watches (CLI 0.23.0)

The CLI alone changes: `board watch <task> --name <name> --stream -- '<command>'` keeps a command running in the watch unit and reports its output lines as events (see [Sources](usage.md#sources) and [Streams](workers.md#streams)). The server and the contract stay as they are. Update machines in any order.

- On a checkout install, restart the watch unit after updating: `board restart watch`. `board self-update` restarts it. A unit that still runs the older code skips a stream watch and logs that it cannot read its file.
- A stream needs the watch unit. On a machine without it, `board watch --stream` is refused; run `board setup --enable`.
- The board shows a stream once the server of this version is deployed. An older page leaves the watch out of its list.

### `board watch --pr-review` (CLI 0.22.0)

A new watch source: the first review or comment someone else leaves on a pull request (see [Sources](usage.md#sources)). Nothing changes on the server, and no feature name is added.

- The watch unit polls it, so restart the unit after updating the CLI on a checkout install: `board restart watch`. `board self-update` restarts it. A unit that still runs the older CLI skips the watch file with a warning in its log until then.
- On the board, a review watch shows once the web app is the version that knows the `pr-review` kind. An older one leaves the entry out of the list and shows the task's other watches.
- The shipped `reviewer` agent's allow list is unchanged. An agent that should wait for reviews needs `Bash(board watch * --pr-review)` and `Bash(board watch * --pr-review *)` in its `allowedTools`.

### Watch times and a self-repairing watch list (CLI 0.21.1)

The CLI alone changes. Run `board self-update` on each machine, or pull and restart the units on a checkout (`board restart`).

- `board watch` names a timer's end once, and an end less than ten minutes away is shown to the second.
- The dispatch tick publishes a task's watches again when the board's list is not the machine's (see [Publishing and stops](workers.md#publishing-and-stops)). On a server without `task.watches` this logs the "does not show watches yet" line on every tick while a task there has open watches.

### Watches on the board (CLI 0.21.0)

A new server feature, `task.watches`. The CLI publishes the sealed list of a task's watches, and the server stores it with the stop requests of the user. The board shows a badge on the card and a **Watches** list on the task page (see [What the board shows of watches](usage.md#what-the-board-shows-of-watches)). A migration adds the columns `watches` and `watch_stops` to `task`.

Update in any order. A CLI sends nothing to a server without the feature and logs one line per process. A server without a CLI that publishes shows no list.

- **Stop** needs both: the dispatch tick of the task's machine ends the watch.
- On a checkout install, restart the watch unit after updating the CLI: `systemctl --user restart agent-board-watch`. `board self-update` restarts it and the listener.
- Watches that are open during the update appear on the board at their next change, or when the task's next watch command runs.

See [Publishing and stops](workers.md#publishing-and-stops).

### `board config` and `board task` (CLI 0.20.0)

Two new commands. `board config` shows and changes this machine's `config.json`. `board task` shows a task's settings and changes its priority, model and working directory. The task page has the same controls for model and directory.

`board config` needs nothing from the server. Changing a task needs the server feature `task.configure`. Update in any order: a machine on an older CLI still runs a changed task correctly.

### Usage status on the board (CLI 0.19.0)

A new server feature, `machine.usage`. The CLI sends a sealed usage status at the end of every dispatch tick, whether or not the machine has `usageLimits`. The board shows a badge on held Todo cards and a usage line in Settings › Machines (see [Usage limits](workers.md#usage-limits)). No worker reads the status.

Update the server first. A migration adds three columns to `machine`.

### Usage limits (CLI 0.18.0)

The CLI alone changes. A machine with `usageLimits` in its `config.json` leaves Todo tasks below a priority unclaimed while its Claude usage is at or over a threshold (see [Usage limits](workers.md#usage-limits)). Nothing changes without the key. Run `board self-update` on each machine that should use it.

### Watches (CLI 0.17.0)

The CLI alone changes: `board watch`, `board watches` and `board unwatch`, a new unit that polls them, and new rules text for runs (see [Waiting](usage.md#waiting)). Update machines in any order. On each machine:

1. Update the CLI.
2. Run `board setup --enable` to install, enable and start the watch unit. Plain `board setup` writes it and prints the command that starts it.
3. Run `board doctor`.

Until the unit runs, the dispatch tick polls the watches at its own pace and logs `WARN … the watch unit is not running; run "board setup --enable"` on each tick.

A `board wait --check` that is open during the update keeps working. Runs that started before the update keep the rule they were given and park with `board wait`, which still works.

### Skills and models on the board (CLI 0.16.0)

A new server feature, `machine.catalog`. The CLI asks `claude` which skills and models the machine has and sends the answer sealed. The browser uses it to complete `/skill` in a prompt or reply and to fill the New task form's Model field. No worker reads it.

Update the server first. A migration adds three columns to `machine`. An updated machine then starts `claude` without a prompt, in one of its directories per dispatch tick. [Skills and models on the board](workers.md#skills-and-models-on-the-board) says what that does and costs.

### A task can hold several pull requests (CLI 0.15.0)

A new server feature, `task.prs`. `board pr` adds a PR instead of replacing the earlier one, and the dispatcher writes the state of each PR. `board pr --remove` needs the server feature `task.pr-remove`.

Update the server first, then every machine. A CLI up to 0.14.0 still works against the new server, but its `board pr` replaces every PR of the task, including the ones a newer CLI added.

The migration moves each task's reported PR into the new `task_pr` table and keeps its state. On a task that also had a reported PR, the state of the PR the prompt names is unknown until the next dispatcher tick, within about 10 minutes.

`board tasks --json` and `board show --json` carry `prs` and `promptPrState` in place of `pr` and `prState`. A script that reads the old keys needs changing.

### Runs are told apart by a run id (CLI 0.14.0)

A new server feature, `task.run`. Every claim gets a run id, and a worker and its agent send it with their calls for the task. An agent left over from a run that was taken back and claimed again on the same machine can then not pause, fail, wait, ask on or move the new run (see [Runs](machine-api.md#runs)).

Update in any order. Until a machine is updated and its listener restarted, its runs are checked by machine only. Runs already going when it updates get the id from their next claim.

### The built-in intake is removed (CLI 0.13.0)

The CLI alone changes. The intake timer and service, the `intake` key of `config.json` and the intake checks of `board doctor` are gone. The `github-reviews` script makes the review tasks instead (`board example github-reviews.sh`).

Update every machine before the script runs anywhere. A CLI that still has the intake would requeue the script's tasks sealed for the creator `intake`, which makes them unreadable.

On each machine that used the intake:

1. Update the CLI and run `board setup`. It stops and deletes the intake timer and service, and says so. Restart the listener.
2. Delete the `intake` key from `config.json` and move its lists into `agents.<name>`. `apps/cli/examples/config.reviews.json` shows the `reviewer` agent. Until then the CLI ignores the key with a warning on each dispatch tick and `board doctor` fails. Nothing stops.
3. Install the script and run it on a timer. [Review requests from GitHub](usage.md#review-requests-from-github) has the unit and the cron line.

What happens to tasks the intake made:

- A task with an agent runs as that agent, and the script requeues it like its own. Once a machine has run it, it stays on that machine like any task. **Re-run fresh** unpins it.
- A task without an agent never runs. A worker that claims one fails it with a note. Close it, or create it again with `board schedule --agent <name>`.
- Such a task shares the script's key, the bare PR URL. For its PR the script answers `exists (other-agent)` and never reviews it again. Closing the task does not help, because a closed key stays closed. `KEY_PREFIX=github-review:` makes the script use new keys. Every open PR is then reviewed once more, as a duplicate.

### Directory settings

The CLI alone changes: `board dirs set` and `unset`, and four settings in the `dirs` entries of `config.json` (see [dirs](#dirs)). Nothing changes on a machine that does not use them, and the server needs no update.

A label travels inside the sealed directory list. The New task form shows it once the web app is deployed too.

### Directory lists on the board

A new server feature, `machine.dirs`. A machine with a `dirs` key sends its list sealed, from its next dispatch tick or its next `board dirs` change. The New task form offers these directories in its Working directory field. The copy is advice and no worker reads it.

Update the server first. A migration adds three columns to `machine`. `board doctor` warns about a server without the feature.

### The `dirs` list is enforced

The CLI alone changes. Nothing changes on a machine until its `config.json` has a `dirs` key, and the first `board dirs add` creates it. Before that, on each machine:

1. Run `board dirs add --from-config`. It lists `defaultCwd`, the lane `cwd`s and the `repos` checkouts that exist.
2. Add the directories you schedule from.
3. Run `board doctor`, which fails for a route the list does not cover.

Existing tasks meet the list at their next start:

- A task in Todo, or a resume, whose directory is not listed goes to Needs me with the reason. List the directory, then press **Re-run fresh** or **Send & continue**.
- A running task finishes.
- A waiting task is woken and then checked like any resume.
- `board schedule` refuses in an unlisted directory.

### Tasks that run as an agent

A new server feature, `task.agent`. The server stores the sealed `agent` of a task and of a schedule, and a migration adds the column to both. Nothing changes for a task without an agent.

The order matters, because a CLI that does not know the field cannot run such a task, only skip it:

1. Update the server.
2. Update every machine's CLI, and define the `agents` the tasks will name in each machine's `config.json` (see [Agents](workers.md#agents)). `board doctor` checks them. Do this before anyone sets an agent.
3. Then use `--agent` or the form's Agent field.

An older CLI cannot open the prompt of such a task, because the prompt is sealed under a context that includes the agent's name (see [Encryption](encryption.md#encryption)). Its dispatcher logs `SKIP <id> cannot decrypt its input` and its worker fails the task without running `claude`. So an older CLI can leave an agent task waiting in Todo, but it never runs one with your permissions.

### Removed

- **Slack.** The Slack integration is gone, including `board notify` and the `slackWebhookFile` key. Remove the key from `config.json` and revoke the old incoming webhook in Slack. A CLI that was not updated keeps posting through it, in clear text.

### Updating the CLI

The board server knows the newest CLI release (`CLI_VERSION`, see [The board server](operations.md#the-board-server)), and every CLI reports its own version. So both sides can tell when a machine is behind.

#### On the board

**Settings › Machines** lists each machine's CLI as the machine last reported it:

| Shown                                          | Meaning                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `0.7.0`                                        | Current.                                                                                   |
| `0.5.0 · update available`                     | Older than the newest release.                                                             |
| `0.4.0 · incompatible — run board self-update` | Its API level is below the server's `minClient`. Its dispatcher fails until it is updated. |
| `version unknown`                              | The machine has not reported a version.                                                    |

A checkout's `x.y.z-dev` compares as `x.y.z`. The board page shows a banner naming every machine that is incompatible, was seen in the last 24 hours and whose token is not revoked.

#### The hint

When a command that reached the board learns of a newer release, it prints one line on stderr after its output:

```text
board 0.7.0 is available (this is 0.6.0); run "board self-update"
```

A checkout is told to `git pull` instead. The hint appears at most once per 24 hours and only when stderr is a terminal. It never appears inside a board run or from `board internal`.

#### `autoUpdate`

The `autoUpdate` key of `config.json` lets the dispatcher fetch the CLI itself.

| Value                    | What the dispatcher does                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `incompatible` (default) | Updates when a tick fails because the board refuses this CLI as too old.                                                                                 |
| `always`                 | Also updates at the start of a tick when the board advertises a newer release and no worker runs. While a worker runs it logs `UPDATE-WAIT` and goes on. |
| `never`                  | Leaves it to you.                                                                                                                                        |

An update runs `board self-update` in-process and asks systemd to restart the listener without waiting. The tick logs what happened and ends with success, and the next tick runs the new binary. Workers run as their own transient units, so the listener restart does not stop them.

When it does not work:

- If the update fails, for example because `gh` is missing or not logged in, the dispatcher logs the reason and does not try again for one hour.
- If the advertised release is not published yet, it tries again after 5 minutes.
- In that time a too-old dispatcher skips its ticks with one `UPDATE-SKIPPED` line each and exit code 0.
- A checkout never updates itself. It logs `UPDATE-NEEDED` with the `git pull` hint on each tick, and a too-old checkout's tick still fails.

The dispatcher records the attempt in `update.json` before it starts, so a tick that its time limit kills does not start the download over on every tick. Each `gh` call is limited to 90 s.

The listener of a machine whose CLI is too old exits on the mismatch and starts no ticks. The update on such a machine comes from the 2-minute dispatch timer.

## Config

A machine's settings live in two places.

- **`~/.config/agent-board/config.json`** holds what decides where work runs and what it may use: the machine's name, the `dirs` list, `agents`, `repos`, `defaultCwd`, `autoUpdate`, `titlePrompt` and `intakeScripts`. `AGENT_BOARD_CONFIG_DIR` changes the directory. Nothing in it is sent to the board except the directory list, as advice for the New task form.
- **The board** holds the tuning of each machine: its lanes and their slots, the three time limits, the usage limits and the label of each listed directory (see [Machine settings on the board](#machine-settings-on-the-board)). The CLI keeps the version it applied in `settings.board.json` beside `config.json`.

`board config` shows every setting with where it comes from (`local`, `board v3` or `default`). `board config set maxRunHours 4` changes one setting, in the file or on the board according to where it lives, and `board config edit` the whole file (`board config edit --board` the settings on the board), both with a check before anything is written (see [Using the board](usage.md)). A text editor works for the file as well.

`board config describe <key>` prints what one key means and where it lives: `board config describe lanes.reviews.slots`. A name you choose can stand as `<name>`, quoted so the shell leaves the brackets alone: `board config describe 'lanes.<name>.slots'`. For completion and checking in an editor, `board config schema --write` saves a JSON Schema as `config.schema.json` beside `config.json` and adds `"$schema": "./config.schema.json"` to it; editors that read JSON Schema (VS Code, JetBrains) then complete the keys and show these descriptions. `board init` does this for a new config, and `board doctor` warns when the file is older than the schema of the installed CLI. The schema covers only what lives in the file, so it does not offer the tuning keys. It is never stricter than the CLI. It flags an unknown key inside an `agents`, `dirs` or `intakeScripts` entry, which the CLI refuses, but not one at the top level, which the CLI only warns about. The tables below are generated from the same descriptions as the schema.

The keys of `config.json`:

<!-- config-keys:start -->

| Key             | Meaning                                                                                                                                                                               | Default                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `machine`       | This machine's name on the board. It must match the name of its token. See [Machine names](#machine-names).                                                                           | The host name up to the first dot.                                     |
| `defaultCwd`    | Where a task without a directory of its own runs. An absolute path (or `~/...`).                                                                                                      | `~`                                                                    |
| `autoUpdate`    | What the dispatcher does when this CLI is behind the board. See [`autoUpdate`](#autoupdate).                                                                                          | `incompatible`                                                         |
| `agents`        | Named agents a task can run as. See [agents](#agents).                                                                                                                                | Absent.                                                                |
| `repos`         | `owner/name` to local checkout. A task whose prompt names a PR of that repository runs there.                                                                                         | None.                                                                  |
| `dirs`          | The directories workers may run in, keyed by path (`~/` works), each with its settings or `{}`. With the key, workers run only in a listed directory or below one. See [dirs](#dirs). | Absent.                                                                |
| `titlePrompt`   | The instructions for the title the agent writes after the first turn of a task you left unnamed. Text of 1 to 2000 characters. See [Titles](workers.md#titles-the-agent-writes).      | Name the subject and the goal, at most 8 words, no quotes (see below). |
| `intakeScripts` | Scripts that print lines to schedule, run by the intake unit. See [intakeScripts](#intakescripts).                                                                                    | Absent.                                                                |

<!-- config-keys:end -->

The built-in `titlePrompt` is: "Write a title for this task as it would appear on a kanban card: at most 8 words, plain words, no quotes, no trailing period. Name the subject and the goal of the work, not the command, skill name or URL used to start it. Reply with the title only." The worker adds the task's prompt and the first turn's answer after it. `board config set titlePrompt "…"` replaces it, and `board config unset titlePrompt` brings it back; a change applies to the next run that starts.

An `intake` key is ignored with a warning, and `board doctor` fails on it. So is a tuning key. See [The built-in intake is removed](#the-built-in-intake-is-removed-cli-0130).

### Machine settings on the board

These are the settings the board holds for each machine, sealed with your data key like everything else (see [Machine settings](encryption.md#the-machine-settings)). They are not keys of `config.json`: a tuning key left in the file is ignored with a warning on every dispatch tick, and `board doctor` fails on it.

<!-- board-keys:start -->

| Setting             | Meaning                                                                                                                                                                                                              | Default                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `lanes`             | Lane name to `{ "slots": n, "default": true }`. At most one lane is marked `default` (without a mark, the first lane is). A lane's directory is the `lane` setting of a `dirs` entry. See [Lanes](workers.md#lanes). | `general`, 3 slots, the default. |
| `pauseAfterMinutes` | A borrowed run is paused for its lane's own work only after this long.                                                                                                                                               | 5                                |
| `inactivityMinutes` | A run with no tool call for this long is stopped.                                                                                                                                                                    | 15                               |
| `maxRunHours`       | A run is stopped after this long, however busy.                                                                                                                                                                      | 6                                |
| `usageLimits`       | Holds Todo tasks back while Claude usage is high. See [usageLimits](#usagelimits).                                                                                                                                   | Absent.                          |
| `handover`          | Writes a hand-over of a parked task's Claude session shortly before its prompt cache expires, and starts the next run fresh from it once the cache has expired. Present (even `{}`): on. See [handover](#handover).  | Absent.                          |
| `labels`            | A short name the New task form shows with the path. 1 to 64 characters, no control characters, no space around it. It lives in the settings the board holds for the machine, not in config.json. See [dirs](#dirs).  | Absent.                          |

<!-- board-keys:end -->

Change them with `board config set` and `board config unset` (`lanes.reviews.slots`, `maxRunHours`, `usageLimits.fiveHour`), `board config edit --board` for the whole document, or `board dirs set <path> label <text>` for a label. Each save is the next version of that machine's settings, compare-and-set: if another save came first (a second command, or the browser's editor under Settings › Machines), nothing is written and you run the command again. These commands are not available inside a run. The dispatcher fetches a newer version when the board's `version` answer names one and applies it from the next tick: a lower limit reaches runs that are already going, and lanes and slots count from the next claim. A lane the settings no longer have does not stop the tasks running in it. A document that does not open or has a value out of its limits changes nothing (a key this CLI does not know is ignored with a warning, so a newer CLI can add settings; `board config set` refuses to save over such a document, and so over a refused one, and says to update the CLI): the machine keeps the last version, logs a warning, and and `board doctor` says why. A machine the board cannot be reached from runs on the last version it applied, and on the defaults when it applied none.

**The first tick of CLI 0.38.0 imports `config.json`.** When the board holds no settings for the machine, the CLI builds a document from the tuning keys in the file and the labels of its directories, saves it as version 1 and takes those keys out of `config.json`, keeping the old file as `config.json.pre-settings`. A lane's `cwd` has no place on the board; it becomes the `lane` setting of a directory. If the directory is listed in `dirs`, that entry takes the lane. If a listed directory covers it, the import adds an entry for that exact path with the lane and the parent's `ciIgnore`, which allows nothing the parent did not. If no listed directory covers it, or the file has no `dirs` key (the import never adds one, since that would start to enforce the list), the `cwd` is dropped, the dispatch log says so and `board doctor` warns about it until you delete `settings.import-notes.json`. If another save came first (the browser, say), the CLI takes the board's document and does not import the file's values, but the keys still leave the file the same way. The same move runs on any tick that finds a tuning key or a label in `config.json` while the board has a document (a lost response, a crash before the file was rewritten), re-reading the file just before it rewrites it and never overwriting an existing `config.json.pre-settings`. A machine that applied a version and finds the board without a document does not save anything by itself: it keeps its copy, `board doctor` says so, and `board config set` or `board config edit --board` saves the copy again above the version it applied. A tuning key that is out of its limits stops the import, and the machine runs on the defaults until you fix it.

A directory's `lane` must name a lane the settings have. One they lack is a warning, not an error: the lane's tasks are not routed to that directory, and `board doctor` and the dispatch log say so.

### Machine names

A name is 1 to 64 characters of letters, digits, `.`, `-` and `_`, starting with a letter or digit. The CLI states this when it refuses a name.

An older token may carry a name outside that shape. It keeps working for what the machine API allows. Settings › Machines shows its name as `(invalid)` and still offers **Revoke**. To use the machine again, issue it a token under a valid name and set `machine` to it.

### usageLimits

A setting on the board (see [Machine settings on the board](#machine-settings-on-the-board)): `board config set usageLimits '{"fiveHour":80,"sevenDay":90}'`, or one window with `board config set usageLimits.fiveHour 80`.

```json
"usageLimits": { "fiveHour": 80, "sevenDay": 90, "priority": "urgent" }
```

- `fiveHour` and `sevenDay` are whole percents from 1 to 100. Each is optional, and a window without a number is not limited.
- `priority` is the lowest priority that still starts: `urgent` (the default), `high` or `normal`. `low` is refused, since it would hold nothing.

[Usage limits](workers.md#usage-limits) describes what is held and when.

### handover

A setting on the board (see [Machine settings on the board](#machine-settings-on-the-board)). While it is there, the machine has the agent of a parked task write a hand-over before the session's prompt cache expires, and starts the next run fresh from it once the cache has expired. `board config set handover '{}'` turns it on with the defaults, and `board config unset handover` turns it off.

```json
"handover": { "afterMinutes": 50, "minContextTokens": 40000 }
```

- `afterMinutes` is how long after the session's last request the hand-over run may start, from 5 to 54. The default is 50. The run is skipped when it cannot start before minute 55, because the cache expires at 60.
- `minContextTokens` is the smallest context, in tokens at the session's last request, that gets a hand-over. The default is 40,000. A smaller session costs little to resume.

Without the setting nothing changes: no hand-over runs, and every run that has a session to resume resumes it. [Hand-over before the cache expires](workers.md#hand-over-before-the-cache-expires) describes when the run starts and how the next run is picked.

### agents

Each agent has `description` and `tools`, and optionally `prompt`, `allowedTools`, `disallowedTools`, `mcpServers`, `env` and `model`. An unknown key inside an agent makes that agent unusable.

An agent can also be a file in the `agents` directory beside `config.json`, which `board agents add` writes, or a definition the board holds for every machine, which `board agents push` puts there. A task names an agent with `board schedule --agent` or the New task form. [Agents](workers.md#agents) has the details.

### dirs

An object keyed by path, where `~/` works. Each value holds the directory's settings, or `{}` for none:

```json
"dirs": { "~/workspace/acme/app": { "repo": "acme/app", "lane": "reviews" } }
```

Manage it with `board dirs add`, `rm`, `set`, `unset` and `list`, which rewrite only this key. The one setting they do not write to the file is `label`: it lives in the settings the board holds for the machine, keyed by the directory's path, and `board dirs set <path> label <text>` saves it there. A `label` left in `config.json` is ignored with a warning.

`board dirs add` sets `repo` itself when the directory is the top level of a git checkout (not a subdirectory, not a linked worktree) whose remote is a GitHub repository. The remote is the one of the current branch's upstream, else `origin`; only `git@github.com:`, `https://github.com/` and `ssh://git@github.com/` URLs count. It sets nothing, and says why, when another entry has that repo or `repos` maps it to a different path. `--no-repo` skips it. Adding a listed directory again sets or corrects its `repo` the same way and keeps its other settings; when git gives no repo, an existing `repo` stays and `add` says it could not confirm it. The remote is read on the machine and `repo` is never sent to the board.

<!-- dirs-settings:start -->

| Setting    | Meaning                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repo`     | `owner/name`. The directory is that repository's checkout, like a `repos` entry. Never sent to the board.                                                                            |
| `default`  | Only `true`. Tasks without a directory run here, like `defaultCwd`. At most one entry.                                                                                               |
| `lane`     | A lane of the machine's settings on the board. That lane's tasks without a directory run here. At most one entry per lane. A lane the board does not have is ignored with a warning. |
| `ciIgnore` | Check names that `board watch --ci` leaves out when started in this directory or below. Stays on this machine: the board is never sent it. See [ciIgnore](#ciignore).                |

<!-- dirs-settings:end -->

A setting wins over the key it stands for (`repos`, `defaultCwd`). Those keys keep working, and `board doctor` and the dispatch log warn when a setting overrides a different path. A lane's directory is only ever the `lane` setting of a directory.

The CLI refuses a config with an unknown setting, a bad value or two entries with the same `repo`, `default` or `lane`. A `lane` the board's settings do not have is a warning. The list holds at most 200 entries.

**The list is enforced from this file.** Without the key, workers run anywhere. With it, even as `{}`, a run starts only in a listed directory or below one. [Where a task runs](workers.md#where-a-task-runs) has the rules.

`board doctor` warns about a listed directory that is gone. It fails for a `defaultCwd`, lane directory or `repos` checkout that the list does not cover.

The CLI also sends the listed directories that exist to the board as a sealed copy, for the New task form's Working directory field: each with its label, whether it is the default and its lane. `repo` and `ciIgnore` are never sent. No worker reads that copy back.

#### ciIgnore

A list of 1 to 20 check names that `board watch --ci` leaves out, started in this directory or one below it (see [CI](usage.md#sources)). Each name is up to 100 characters without control characters, and `*` stands for any characters. It stays on this machine: the board is never sent it. `board dirs set ciIgnore 'policy-bot*,hold *'` takes a comma-separated list and replaces the whole list, so a name cannot hold a comma there; edit config.json for one that does.

It is for checks that wait for a person and never finish alone, such as an approval gate like policy-bot or a CI hold job. A `--ci` watch looks up the entry with the longest path that covers its working directory, so a worktree below a listed checkout takes the checkout's list, and merges it with its own `--ignore` flags. It reads the list once, when the watch starts: a later change of the config does not touch a watch that is open.

### intakeScripts

An object keyed by script name. Each value holds `command` (the argv, a list), `mode` (`batch` or `stream`), `every` and `timeout` (a batch script only) and `dir`, and optionally `close`. [Intake scripts](usage.md#intake-scripts) has the meaning of each, and `board intake add`, `rm` and `list` manage the key. The CLI refuses a config with an unknown setting, a bad name or value, a batch script without `every`, or a stream script with `every` or `timeout`. A directory that `dirs` does not list does not stop the config: `board doctor` fails for it and the script does not start. An older CLI ignores the key and warns about it.

### Files

The config directory is `~/.config/agent-board` (`AGENT_BOARD_CONFIG_DIR`):

| Path                         | Purpose                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `config.json`                | The machine's local settings above.                                                                                                  |
| `config.schema.json`         | The JSON Schema of `config.json`, written by `board config schema --write`. Only an editor reads it.                                 |
| `settings.board.json`        | The board's settings of this machine as the CLI applied them, with their version. Written by the apply and by `board config set`.    |
| `config.json.pre-settings`   | `config.json` as it was before the import moved its tuning keys to the board. Nothing reads it.                                      |
| `settings.import-notes.json` | The lane directories the import had to drop, for `board doctor`. Delete it once you have dealt with them.                            |
| `web.json`                   | The board's `url`. Plain `http` is refused except for localhost.                                                                     |
| `env`                        | The token and the data key.                                                                                                          |
| `agents/`                    | Agent definitions as files, one per agent.                                                                                           |
| `agents.board/`              | The board's agent definitions as this machine applied them, and `state.json` with the version and hashes. Written by the apply only. |
| `agents.replaced/`           | Local definitions an apply moved aside for the board's. Nothing reads them.                                                          |

The CLI builds every task link it prints as `<url>/t/<id>` from `web.json`. The board's own answers carry no link. The CLI reads `web.json` and `env` on its first call to the board, so a command that fails on a usage error needs neither.

The state directory is `~/.local/state/agent-board` (`AGENT_BOARD_STATE_DIR`, or `XDG_STATE_HOME`):

| Path                         | Purpose                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `logs/<task>.log`            | The task's log, emptied when a worker starts. The worker's own fatal errors are appended to it.             |
| `sessions/<task>`            | The Claude session this machine started for the task.                                                       |
| `watches/<task>/`            | The task's watches and their events (see [Watches](workers.md#watches)).                                    |
| `intake/`                    | The keys, status, locks and heartbeat of the intake scripts (see [Files](workers.md#files)).                |
| `logs/intake/<script>.log`   | The log of an intake script's runs.                                                                         |
| `waits/<task>.json`          | A check stored by `board wait --check` (see [Waiting](usage.md#waiting)).                                   |
| `worktree-locks/<task>.json` | The worktrees the task locked (see [Where a task runs](workers.md#where-a-task-runs)).                      |
| `catalog/`                   | What `claude` reported as skills and models, one file per directory.                                        |
| `usage.json`                 | The usage this machine's runs reported, one entry per window (see [Usage limits](workers.md#usage-limits)). |
| `pr-refresh.json`            | The time of the last PR state lookup.                                                                       |
| `update.json`                | The last update hint and the last self-update attempt.                                                      |

The dispatcher deletes a task's log and session record once the task is done, closed or deleted and the file has not changed for 14 days. A task in any other column keeps them, so it can still be resumed. A done task brought back after that cannot resume its session and needs **Re-run fresh**.

The run directory holds what lives only while runs go on: heartbeats, pause flags and the dispatch lock. It is `$XDG_RUNTIME_DIR/agent-board` on Linux and `~/.local/state/agent-board/run` on macOS. `AGENT_BOARD_RUN_DIR` overrides it.
