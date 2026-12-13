---
name: arbor
description: Read and manage Arbor, the app that shares this person's agent accounts through a local proxy, from the command line. Use when asked about the proxy, account limits, caps or routing, machine health, live or recent agent sessions, usage and cost, alerts, keeping machines in line with the setup repo (Sync), the session archive, cloud sandboxes (Compute, including linking a sandbox you just made), or Arbor's settings, and for questions about what agents did across past sessions (tools and commands run, errors, tokens and cost, who started the work, how pull requests ended up), which `arbor query` answers in SQL.
---

# Arbor from the command line

`arbor` talks to the Arbor app running on this Mac over a private socket. Every change goes through the app the
same way its window makes it. The window can stay closed. It only works on the Mac where Arbor runs; on
any other machine, say so instead of trying.

## Start here

- `arbor doctor` checks that Arbor is reachable. Exit 69 means Arbor isn't running or isn't answering.
- `arbor status` gives the proxy, machines, live sessions, unread alerts and accounts paused at their cap, shelved or
  nearly out. A paused account is back by itself at its reset. A shelved one was turned off on purpose (`arbor accounts`
  gives the reason when Arbor knows it, like a free plan or an account on hold), so its limits aren't spare capacity: don't suggest turning it
  back on to get more room unless the person asks.
- `arbor help` lists every command; `arbor help <command>` explains one with examples.
- `arbor query` answers questions about what agents did in past sessions, in SQL: see "Asking about past sessions".
- Add `--json` to any command to get Arbor's answer as JSON. Use it whenever you need to read values rather than
  show them.

## Reading

| Ask | Command |
| --- | --- |
| Machine health | `arbor machines`, or `arbor machines <name>` for one in full |
| A machine's readings over more than the last hour (CPU, memory, disk, swap, load, temperatures, network, agent sessions), one value a bucket, null where nothing was read | `arbor call get_machine_history machine=<name> windowMs=86400000` (up to 90 days) |
| Machine pools and who would take each one's next run | `arbor pools` |
| Sessions started on pools, and how each went | `arbor pools recent`, or `arbor pools recent <pool>` |
| Connect to a pool over SSH | `ssh arbor-<pool>`, once its page in Arbor says it's ready; `arbor pools connect` is that host's ProxyCommand, not something to run yourself. Each host name stays on its first machine; `arbor call forget_pool_ssh_name --args '{"poolId":"<id>","name":"<host>"}'` lets it pick again |
| Last waiting count published to the tray, excluding snoozed rows and finished turns | `arbor call get_fleet_tray_counts` |
| Sessions | `arbor sessions` (recent), `arbor sessions --live` (running now, with cost per hour) |
| Sessions that used a lot of tokens lately, as Arbor's heavy-session alert sees them | `arbor call get_heavy_sessions start=<ISO time> minTokens=<tokens>` |
| Usage and cost | `arbor usage today`, `arbor usage 7d`, `arbor usage 30d` |
| Accounts and limits | `arbor accounts` (`--provider codex` for one provider), or `arbor accounts refresh [provider]` to read limits again (skips accounts in 429 cooldown unless `--force`) |
| ChatGPT's own token counts for each Codex account, as its profile page shows them (lifetime tokens, busiest day, streaks, tokens a day), with a total that counts an account signed in twice once. It's every Codex use the account had, where Usage › All time only counts transcripts the archive keeps | `arbor call accounts.codexProfile --json` (`account=<id>` for one) |
| An account limit's readings over the last four weeks, every account of one provider, as the forecast on Accounts › Limits reads them (the window is the label `arbor accounts` shows, such as `7-day Fable window` or `Weekly limit`). An account Arbor used a reset on also lists `resetsUsed`: when, and which reset | `arbor call get_limit_trend provider=claude window='7-day Fable window' sinceMs=0` |
| Automatic account order | `arbor routing` |
| What Arbor changed about routing by itself (account order, accounts fenced to their reserve or opened again, accounts it had the proxy stop resting once their limit was refilled), newest first | `arbor call routing.log` |
| Which accounts have each extra model (one the proxy doesn't have built in), as Settings › Extra models last checked; Arbor keeps a model from the accounts without it, and the accounts with it keep a reserve of their limit for it (`open` above it, `fenced` at it so they serve only the model, `lending` once every other account is out) | `arbor call extraModels.access` |
| The models one sign-in keeps from its account, or an Antigravity sign-in's project id (by its file name in Accounts › Sign-ins; the file itself is never shown) | `arbor call get_auth_file_excluded_models name=<file>.json`, `arbor call get_auth_file_project_id name=<file>.json` |
| Alerts | `arbor alerts` |
| Where each machine stands against the setup repo: in step, or behind on files, skills, MCP servers, hooks, plugins or projects (the same count as Sync › Overview and the sidebar) | `arbor sync`, then `arbor sync <machine>` for what bringing it in line would change (every kind, as Sync › Overview plans it) and the files and skills that differ; `arbor call get_sync_standing repo=<setup repo folder>` lists each item behind. An item marked edited there (`editedHere`, `bothChanged`) was changed on the machine since it last matched the repo: `arbor sync apply` leaves it alone, and the user decides in Sync whether to take it into the repo, keep it as the machine's own, or use the repo's |
| Where the setup repo's projects are on each machine (its projects/ folder): in place, linked, elsewhere, missing or blocked | `arbor call get_project_drift repo=<setup repo folder>`; `arbor call scan_projects machine=<name> repo=<folder>` looks again |
| Proxy core | `arbor core` |
| Session archive condition and next pass without counting files | `arbor call get_session_archive_health` |
| Session archive | `arbor archive` |
| What happened inside kept Claude Code, Codex, Pi and OpenClaw sessions, as SQL: every message, model call with its tokens, tool call and result, shell command (its program, whether it piped into head or tail), hook run and file touched | `arbor query "SELECT tool, count(*) AS calls FROM tool_calls WHERE day >= '2026-10-01' GROUP BY ALL ORDER BY calls DESC" --json`. `arbor query --saved` lists ready-made questions and `arbor query --saved tool-errors` runs one (`--saved --json` gives each one's SQL to adapt); `arbor query --tables` lists the tables and columns; `arbor help query` has more. `sessions` is one row a session with its tokens, tool calls, errors and cost, `turns` one row a prompt with who sent it (`origin`: person, program, subagent, schedule or agent) and the requests, tokens, tool calls and time it led to, `proxy_requests` is each request as the proxy saw it (provider, account, latency, time to first token, cost), `pull_requests` is each pull request a Claude Code session linked to with how it last stood on GitHub (`state`: open, merged or closed; `merged`, `review`, `checks`) and `pull_request_links` says which sessions those were (`--saved pull-request-outcomes` compares the work behind merged and closed ones), `speed` is tokens per second for each streamed reply, `tools` one row a tool call with how it ended (`is_error`, `exit_code`, `elapsed_ms`), and `commands` has each command's exit code. A session kept more than once is counted once; `lines_all`, `requests_all` and so on include the repeats, marked by `repeat`. One DuckDB SELECT, 200 rows unless `--limit`, long text cut unless `--full`. Needs analytics on. An answer that selects `text`, `command`, `stdout` or `rest` holds what was said in those sessions: select them only when the question needs them |
| The archive's analytics tables: on or off, what they hold, rows, size on the drive, how many session files are still to read and how many couldn't be read (`setAside`) | `arbor call get_session_archive_status --json` (`.analytics`) |
| Scheduled automations, Arbor's, other apps' and schedules made in ultradian by hand (`ultradian:<machine>:<name>`) | `arbor call list_automations`, then `arbor call get_automation id=<id>` and `arbor call list_automation_runs id=<id>` (an ultradian schedule's runs are read from its machine) |
| Saved settings | `arbor settings`, `arbor settings get <name>` |
| Proxmox capacity and history with infrastructure monitoring on | `arbor call get_compute --json` gives each datacenter’s `dcId`, node CPU counts, usage, running guest allocations, per-pool guest usage and storage. `arbor call get_proxmox_history dcId=<id> period=hour --json` reads CPU and I/O wait fractions weighted by logical CPUs, RAM bytes and network bytes per second for the current online nodes. Use `period=hour`, `day`, `week` or `month` and optionally `node=<name>`. A missing reading on any included node leaves a gap for that metric. |
| Sandboxes at a provider connected in Settings › Compute (Boat, Proxmox): each one's state, size, CPU and memory, plan hours this month, auto-stop, the machine and session that started it, how many commands started through the provider are still running in it and when the newest began, and whether it looks forgotten (never while its CPU is busy); the provider's limits, remaining wallet credit in USD (`walletBalanceDollars`, null if unreported), and when remaining plan hours run out at the current rate | `arbor call get_compute --json` (from memory; `arbor call refresh_compute` reads the provider now). `arbor call get_compute_sandbox_history provider=<boat\|proxmox> sandboxId=<id>` gives one sandbox's CPU and memory over about two hours. Nothing about Compute is there until a provider is connected |
| What could come off a machine: agent homes, agents and how each was installed, startup items whose program is gone, the agents' logs and caches, with sizes; how many of each home's session files the session archive holds (`archive`); and what's set aside there | `arbor call check_machine_cleanup machine=<name>` (looks again, read-only); `arbor call get_machine_cleanup machine=<name>` gives the last look without one |

Machines can be named by their name or their SSH host, in any case (`cedar-dev-01` finds "Cedar dev 01"). Accounts
are named by the short id in the first column of `arbor accounts` (like `a6bd830`), since their names are partly
hidden.

## Asking about past sessions

With analytics on (Settings › Session Archive), every kept Claude Code, Codex, Pi and OpenClaw session is rows you
can query. Reach for it when the question is about what agents did, not how Arbor stands: which tools fail, what
agents run in the shell, what a model costs or how fast it writes, who started the work, whether the pull requests
sessions worked on merged.

1. `arbor query --saved` lists ready-made questions; `arbor query --saved <name>` runs one. Start there:

   | Question | Saved name |
   | --- | --- |
   | Which tools or programs fail most | `tool-errors`, `programs` |
   | How agents use the shell | `shell-habits`, `inline-scripts` |
   | Speed, cost and cache use by model | `speed-by-model`, `cost-by-model`, `cost-by-day`, `cache-hits` |
   | What one prompt leads to, and how long it takes | `requests-per-prompt`, `turn-time` |
   | Who the work was for: a person, a program, a schedule, another agent | `who-asked` |
   | How linked pull requests ended up, and what was spent on them | `pull-request-outcomes`, `pull-requests` |

2. For anything else, `arbor query --saved --json` gives each one's SQL to adapt, `arbor query --tables` lists every
   table and column, and `arbor help query` explains them. Then `arbor query "SELECT …" --json`.

Getting a right answer:

- Narrow by `day` (a UTC date) whenever you can. A query that reads `rest` or `text` across every day is slow enough
  to be cut off.
- Count prompts with `kind = 'prompt' AND meta IS NOT TRUE`; the rest are ones an agent made for itself.
- Start from `sessions` (one row a session), `turns` (one row a prompt), `tools` (one row a tool call) and
  `pull_requests` (one row a pull request) before the raw tables.
- Join raw tables on `source` and `line`, not on `session_id` alone.
- `cost` is at list prices as the proxy saw the request, not what a subscription charged.
- Pull requests are linked only where the agent wrote the link down, which Claude Code does and the others don't.
- `text`, `command`, `stdout` and `rest` hold what was said. Select them only when the question needs them, and
  don't paste them anywhere the person didn't ask for.

## Changing things

Changes Arbor would confirm in its window (stopping or restarting the proxy, pausing an account, applying Sync,
installing a core, marking alerts seen, removing things) don't happen on the first try. The command prints what it
would do and exits 10. Then:

1. Show the person that plan, in plain words.
2. Run the same command again with `--yes` only once they've agreed to it. Never add `--yes` on your own.

Other changes (a cap, routing on or off, a saved setting) happen straight away; still only make them when asked.

| Change | Command |
| --- | --- |
| Shelve or resume an account | `arbor accounts pause <id>` shelves it, `arbor accounts resume <id>` turns it back on |
| Cap an account at a percent of its limits, or clear it | `arbor accounts cap <id> 50`, `arbor accounts cap <id> off` |
| Automatic account order for a provider | `arbor routing claude on`, `arbor routing codex off` |
| The reserve the accounts with an extra model keep for it: `mode` `auto` (smart, twice this week's use until the reset), `fixed` with `percent`, `never` or `only` (they serve nothing else); `lend` `floor`, `all` or `hold` for once every other account is out | `arbor call extraModels.reserve provider=codex model=<id> mode=fixed percent=10 lend=floor` |
| Whether the setup repo is kept in step with its remote (fetched every 15 minutes, fast-forwarded when only behind, pushed when only ahead and after Arbor commits; never merged or forced), when it was last fetched, pulled and pushed, and what stopped it (diverged, synced files not committed, sign-in or network trouble) | `arbor sync repo`; `arbor call keep_setup_repo_now` runs a round now |
| Whether machines are brought in line by themselves (only what the repo moved on and Arbor backs up; an edit made on the machine, a removal, plugins and MCP servers wait for the user), each one's last run, what stopped it, and pausing one | `arbor sync auto`; `arbor sync auto pause <machine>` / `arbor sync auto resume <machine>` |
| Bring a machine in line with the setup repo | `arbor sync apply <machine>`: the same plan and steps as Sync › Overview's Bring in line (files and hook scripts, plugins, MCP servers, hooks, skills, then the tools .agents/tools.json lists; backed up first where Arbor writes the file; undo it in Sync › Repo › History, apart from tools, which can't be undone) |
| Keep a project with no remote (projects/_local/<name>) in step across machines through the hub on this Mac | `arbor call sync_local_project repo=<setup repo folder> project=_local/<name>`; then each checkout can fast-forward to `arbor/<branch>` |
| Put the schemas for machine and project files in the setup repo, each as a commit | `arbor call add_setup_schemas repo=<setup repo folder>` |
| Put a project where the setup repo wants it on a machine: link, clone, move, fast-forward or fetch | `arbor call apply_project_fixes repo=<folder> machine=<name> --args '{"fixes":[{"project":"owner/name","fix":"link"}]}'` (needs `--yes`; backed up, undo it in Sync › Repo › History) |
| What each tool's installer has newer on a machine (Homebrew, mise, npm, corepack, rustup, Node's version managers, and bun, deno and uv's own updaters, proven from where each tool really is) | `arbor call check_tool_updates machine=<name> refresh=false` (`refresh=true` has Homebrew fetch its list first); the newest each installer has is under `updates.latest`, and each tool's installer under `tools[].owner` |
| Update or remove tools on a machine with the installers that put them there, each on its own so one failing doesn't stop the rest | `arbor call change_tools machine=<name> --args '{"changes":[{"tool":"uv","action":"update","version":null}]}'` (needs `--yes`; a Node version manager's Node needs `version`). It can't be undone, so show the person each tool, its installer and version first. A tool with no proven owner, or one the system's packages own (sudo), is refused: hand it to an agent. Look at the tools again after (`scan_toolchain`) to see which took |
| Keep a tool in the setup repo's .agents/tools.json for every machine, or give one machine its own value | `arbor call set_setup_tool repo=<setup repo folder> tool=<node, uv, …> value=<latest, a version like 22, or removed>` (add `machine=<name>` for one machine, where `own` leaves the tool to it; `value=` with nothing takes it out). A commit; machines that differ are behind on it until brought in line |
| Bring only a machine's tools in line with .agents/tools.json | `arbor call apply_repo_tools repo=<setup repo folder> machine=<name>` (needs `--yes`): installs what's missing with the first installer the file's order for its OS names that the machine has, updates or pins with the installer that put each tool there, and removes what's `removed`. Each says how it went; can't be undone |
| Install, remove or pick the default of Node's versions with a machine's version managers | `arbor call change_node_versions machine=<name> --args '{"changes":[{"manager":"nvm","version":"22","action":"install"}]}'` (needs `--yes`; `uninstall` and `setDefault` take a version the last scan found the manager keeping) |
| Proxy core | `arbor core start`, `arbor core stop`, `arbor core restart`, `arbor core install [version]` |
| Mark every alert seen | `arbor alerts seen` |
| Link a sandbox to the machine and session that made it, so Compute shows where it came from | `arbor call link-compute-sandbox provider=boat sandboxId=<sandbox id> machine=<machine name> session=<session id>` (or `provider=proxmox sandboxId=pve:<dc-id>:<vmid>`; see "Sandboxes"); `arbor call unlink-compute-sandbox provider=boat sandboxId=<sandbox id>` drops the link |
| Disconnect a Compute provider: Arbor forgets its key and stops reading it. It can't be undone; connecting again needs the key pasted in the window | `arbor call disconnect_compute_provider provider=<boat\|proxmox>` (needs `--yes`) |
| Pause or resume an automation | `arbor call set_automation_enabled id=<id> enabled=false` (or `true`) |
| Run an automation now, precheck first | `arbor call run_automation_now id=<id>` |
| Copy another app's automation into Arbor, paused | `arbor call copy_automation_into_arbor id=<id> pauseOriginal=false` (`true` pauses the original too). One whose schedule Arbor can't read, as a Claude scheduled task's, is refused rather than given a made-up one: ask the person for a schedule and make it with `save_automation` |
| Set up or update the background runner on a machine, so its automations run with Arbor closed; also puts ultradian's skill in that machine's agent homes | `arbor call install_background_runner machine=<name>` (needs `--yes`) |
| Put Grove's health probe on a machine, or update it, so its readings stream every two seconds instead of one SSH read a round; started under launchd or a systemd user unit there. Arbor also updates a probe already on a machine by itself when it carries a newer release (never a machine without one, never to an older release) | `arbor call install_machine_probe machine=<name>` (needs `--yes`); `arbor call get_machine_probes` says which machines have one, which are streaming, each probe's `version`, and `updateError` when Arbor's own update of it failed (the old probe keeps streaming and Arbor tries again later) |
| Trust a machine whose checks fail with "No … host key is known" | Only in the window: Connect on its Machines row shows the key's fingerprint to compare, then trusts it. Arbor never accepts a new host key by itself, and the command line can't trust one |
| Take a machine's health probe off it, with its folder (the history Arbor kept stays) | `arbor call uninstall_machine_probe machine=<name>` (needs `--yes`) |
| Give automations their proxy key (Claude and Codex automations reach the proxy with it, whatever a machine is signed in to) | `arbor call add_automations_key` (needs `--yes`) |
| Compare two snapshots of local work (microseconds, rows, bytes and hours reused). Divide the change in `process.cpuUs` by that in `process.wallUs` for cores used. Compare with the other jobs’ exclusive CPU deltas over several minutes; jobs report on completion. The remainder includes unmeasured work, not WebKit or the core. | `arbor call get_work_counters` |
| Clear Settings › Diagnostics' list of Arbor's calls to machines and the core, or only one machine's | `arbor call clear_call_diagnostics` (add `machine=<name>` for one; needs `--yes`). `undo_clear_call_diagnostics` with the `clearedAtMs`, `previousClearedAtMs` and `machine` it returned brings them back |
| Set the address machines try first to reach the proxy, or clear it | `arbor call set_automation_proxy_address address=<url>` (`address=` clears it) |
| Let Claude Code delete each kept machine's sessions after some days, only once the session archive holds every one old enough to go (it keeps everything otherwise); or stop | `arbor call set_session_archive_trim days=30` (14 to 365; no `days` turns it off and puts the homes Arbor trimmed back to keeping everything). Arbor changes only each Claude Code home's cleanupPeriodDays, backed up and undoable in Sync › Repo › History; each home's standing is `.sources[].trim` in `arbor archive --json` |
| Keep the archive's analytics tables up, or stop | `arbor call set_session_archive_analytics enabled=true detail=everything` (`detail=numbers` leaves out what was said; turning it on downloads the DuckDB query engine once; off keeps the tables) |
| Make the analytics tables again from the kept sessions, or delete them when analytics is off | `arbor call clear_session_archive_analytics` (it happens at the archive's next check; the kept sessions are untouched) |
| Put kept sessions back together from the session archive, one folder per session with its transcripts and a session.json naming its machine, project and branch | `arbor archive export --project <name> --since 30d --out <new or empty folder>` (also `--machine <name>`, `--since 2026-09-01`, `--all-versions`). The folder holds whole transcripts, unencrypted: only export when asked, to where they asked |
| Set things on a machine aside, from its last clean-up look: an agent home, a log or cache folder, or a leftover startup item | `arbor call remove_cleanup_items machine=<name> --args '{"items":[{"group":"cache","path":"~/.claude/debug"}]}'` (needs `--yes`; moved into a set-aside folder on that machine, not deleted, and refused when anything changed since the look; undo it with `restore_set_aside` or in Sync › Repo › History). A home whose session files aren't all archived is refused unless the args add `"allowUnarchived":true`: tell the person how many aren't archived first, and that an agent still running from an active home makes a new one |
| Take an agent's install off a machine, from its last clean-up look (`agents`, by `path`) | `arbor call uninstall_cleanup_agent machine=<name> path=<path as listed>` (needs `--yes`). Its own installer's copy (`removal` native) is set aside with Undo; a package manager's (`packageManager`) runs the `command` listed, which can't be undone, so show the person that exact command first, and say when it's the machine's only Claude Code or Codex and the machine is in a pool (`routed`). An `unknown` one is refused: the person removes it the way they installed it |
| Put something set aside back, or delete it for good | `arbor call restore_set_aside machine=<name> stamp=<stamp>` (add `item=<n>` for one); `arbor call delete_set_aside machine=<name> --args '{"items":[{"stamp":"<stamp>","item":0}]}'` (both need `--yes`; deleting can't be undone, so only when the person asks for it) |
| Start a session on whichever pool member has room and the repository | `arbor pools start <pool> --repo <owner/name> --agent claude --prompt "…"` (asks first). It works in its own worktree off the default branch, in Orca there, or add `--cli` for the agent's own command line (and `--model`). `--folder <path>` instead of `--repo`; `--prompt -` reads stdin. Over MCP it's the `start_pool_run` tool |

Stopping or restarting the proxy cuts off every agent using it for a moment, on every machine. Say so when you show
the plan.

## Sandboxes

When you make a sandbox at a provider Arbor reads (Boat, Proxmox), link it straight after, in the same step:

```sh
arbor call link-compute-sandbox provider=boat sandboxId=bx_23456789 machine=cam-mbp session=<your session id>
arbor call link-compute-sandbox provider=proxmox sandboxId=pve:<dc-id>:500 machine=cam-mbp session=<your session id>
```

- `machine` is the machine you're on: its name as `arbor machines` lists it, or its SSH host, in any case (on the
  machine itself `machine="$(hostname)"` usually does it). Arbor refuses one it doesn't know, or one that fits two
  machines; it never guesses one from the sandbox's name.
- `session` is your own agent session's id, as it is. Leave it out when you don't know it.
- The sandbox needn't be listed yet: Arbor reads the provider once a minute. A link to a sandbox that's gone is
  dropped by itself.
- The provider's key goes in only through Arbor's window (Settings › Compute), and Arbor never shows it back.

`arbor call get_compute --json` returns the Proxmox provider's `datacenters`, each with its own monitoring policy,
status and read time. `inventory` requires **Monitor infrastructure** in Settings › Compute. Use the
exact `pve:<dc-id>:<vmid>` ID from the provider’s `sandboxes` for links, unlinking and history. Only link and unlink
accept `pve:<vmid>` when unambiguous. With multiple datacenters, disconnect one in Settings, not via the CLI.
`inventory.availablePools` lists discovered service pool choices. `endpointLabels` contains only user-supplied labels.
`backup.lastAtMs` can come from a retained archive or, without archive access, a successful single-guest task.
Only `archivesAtMs` indicates a complete listing. A missing value leaves backup freshness unknown.
This inventory is read-only. Only link sandboxes, never services, warm standbys or templates.
Check the observation times: a missing value means unknown, `ttlUnknown` is not disabled auto-stop, available RAM
isn't a placement guarantee, and `covered` means inclusion in an enabled backup job, not a successful restore.
Monitoring preferences and opening a guest in Proxmox are window-only.

## Cleaning up a machine

What could come off a machine, and taking it off, are the same flow as its page's Clean up section. Nothing is deleted:
things are set aside on the machine and can be put back, apart from a package manager's uninstall and Delete for good.

1. Look: `arbor call check_machine_cleanup machine=cam-mbp --json`. It lists `homes` (with `archive`: how many session
   files the session archive holds), `agents` (with `removal` and `command`), `leftovers`, `caches` and `aside`.
2. Set something aside: `arbor call remove_cleanup_items machine=cam-mbp --args '{"items":[{"group":"cache","path":"~/.claude/debug"}]}' --yes`.
   A home whose session files aren't all archived also needs `"allowUnarchived":true`; say how many first.
3. Take an agent off: `arbor call uninstall_cleanup_agent machine=cam-mbp path=/opt/homebrew/bin/codex --yes`, after
   showing the person the `command` it runs.
4. Put it back: `arbor call restore_set_aside machine=cam-mbp stamp=<stamp> --yes`, or delete it for good with
   `delete_set_aside` only when asked.

## Anything else

`arbor commands [filter]` lists every command the app has, with its arguments and whether it reads, changes or asks
first. Call one with `arbor call <command> name=value …` (values are read as JSON when they can be, or pass
`--args '{…}'`). The same `--yes` rule applies.

`arbor watch [event…]` prints the app's events as they happen, until stopped.

## Exit codes

0 done, 1 failed (the message says why, including when changes from the command line are turned off in Arbor's
Settings › App › Command line), 2 the command was used wrongly, 10 needs `--yes`, 69 Arbor isn't running or
answering (or the command line is turned off there), 76 `arbor` and the app are different versions, 77 the socket
belongs to another user.

## What arbor never does

It can't claim or spend resets, reach the proxy's raw management API, read an account's credential file, set or show
a Compute provider's key, or show secrets: keys and tokens come back as `[hidden]`. Don't try to work around any of that.
