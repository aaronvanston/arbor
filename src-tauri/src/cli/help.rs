//! `arbor help <command>` and `arbor <command> --help`: one command's usage with examples, so nobody (person or agent)
//! has to guess from the full list.

/// Each command's own help, by its first word.
const TOPICS: &[(&str, &str)] = &[
    (
        "status",
        "arbor status

The proxy, machine health, live sessions, unread alerts and accounts that are off or nearly out. Running arbor with
no command does the same.

  arbor status
  arbor status --json
",
    ),
    (
        "machines",
        "arbor machines [name]

Every machine's health, or one machine in full (as JSON). A machine can be named by its name or its SSH host, in any
case.

  arbor machines
  arbor machines cam-mbp
",
    ),
    (
        "pools",
        "arbor pools
arbor pools start <pool> (--repo <owner/name> | --folder <path>) --agent <claude|codex> --prompt <text|->
                  [--cli] [--model <model>] [--title <title>] [--no-worktree] [--fallback]
arbor pools recent [pool]
arbor pools connect <pool> [host]

Each machine pool, who would most likely take its next run, and why each other member couldn't now (full, busy, not
answering). Pools are made and changed in Arbor's Settings › Pools.

`pools start` starts a session on whichever member has room and a checkout of the repository, in its own copy
wherever that is on the machine, in a worktree of its own off the default branch (--no-worktree works in the
checkout). It runs in Orca there, or on the agent's own command line with --cli (--fallback lets Orca's fall back to
it on a member without Orca); a model can only be chosen on the command line. A repository is named owner/name when
the members' scans show one match, or in full as host/owner/name. --prompt - reads the prompt from stdin; Arbor hands
it over and doesn't keep it. Like New session in Arbor, it asks first: run it again with --yes once agreed. A pool
that's full waits, spills or refuses as it's set to. `pools recent` lists the sessions started on pools.

`pools connect` carries one SSH connection to the member Arbor picks, as the ProxyCommand of the pool's host in
Arbor's SSH config: connect with `ssh arbor-<pool>` rather than running it yourself. A host name stays on the member
its first connection went to until that member is off, removed or stops answering, or the name is forgotten with
`arbor call forget_pool_ssh_name`; `arbor-<pool>-<anything>` is a host of its own. This Mac is never picked, since
the connection starts here.

  arbor pools
  arbor pools --json
  arbor pools start builds --repo acme/storefront --agent claude --prompt 'Fix the flaky upload test'
  arbor pools start builds --folder ~/src/notes --agent codex --cli --model gpt-5.5 --prompt - < task.md
  arbor pools recent builds
  ssh arbor-builds
",
    ),
    (
        "sessions",
        "arbor sessions [--live]

Recent agent sessions, or with --live the ones running now and what they cost an hour.

  arbor sessions
  arbor sessions --live
",
    ),
    (
        "usage",
        "arbor usage [today|7d|30d]

Requests, tokens and cost over the range (today when left out).

  arbor usage
  arbor usage 7d --json
",
    ),
    (
        "accounts",
        "arbor accounts [--provider <provider>]
arbor accounts refresh [provider] [--force]
arbor accounts pause|resume <account>
arbor accounts cap <account> <percent|off>

Signed-in accounts and their limits; refresh reads the limits again, respecting active rate-limit cooldowns unless
--force is passed. Name a provider (like codex or claude) to narrow the list and refresh to that provider alone. An
account is named by the short id in the first column (like a6bd830). Its state is on, paused (at its cap, back by itself
at the reset) or shelved (turned off on purpose, with the reason when Arbor knows it, like a free plan): a shelved
account's limits aren't spare capacity. Pausing shelves an account, and asks first: it prints the plan and needs --yes.
A cap pauses the account once it has used that percent of its limits and resumes it at the reset.

  arbor accounts
  arbor accounts --provider codex
  arbor accounts refresh
  arbor accounts refresh codex
  arbor accounts refresh claude --force
  arbor accounts pause a6bd830           (prints the plan)
  arbor accounts pause a6bd830 --yes
  arbor accounts cap a6bd830 80
  arbor accounts cap a6bd830 off
",
    ),
    (
        "routing",
        "arbor routing [<provider> on|off]

Whether Arbor orders each provider's accounts by their limits automatically, or turns that on or off for one.

  arbor routing
  arbor routing claude on
  arbor routing codex off
",
    ),
    (
        "alerts",
        "arbor alerts [seen]

Recent alerts, or mark every one seen (asks first, so it needs --yes).

  arbor alerts
  arbor alerts seen --yes
",
    ),
    (
        "sync",
        "arbor sync
arbor sync repo
arbor sync auto
arbor sync auto pause <machine>
arbor sync auto resume <machine>
arbor sync <machine>
arbor sync apply <machine>

Where each machine stands against the setup repo (in step, or behind on files, skills, MCP servers, hooks, plugins
or projects, as Sync › Overview counts them), the files and skills Sync would change on one, or bring those in line.
`sync auto` lists each machine brought in line by itself (only what the repo moved on and Arbor
backs up; edits made on a machine, removals, plugins and MCP servers wait for you), and pauses or resumes one.
`sync repo` says whether the setup repo is kept in step with its remote, when it was last
fetched, pulled and pushed, and what stopped it. Applying asks first: it prints the plan and needs --yes. Every file is backed up before it changes, and Sync › Repo ›
History can undo it.

  arbor sync
  arbor sync repo
  arbor sync cam-mbp
  arbor sync apply cam-mbp             (prints the plan)
  arbor sync apply cam-mbp --yes
",
    ),
    (
        "core",
        "arbor core [status|start|stop|restart|install [version]]

The proxy core's status, or start, stop, restart or install it. Everything but status asks first and needs --yes;
stopping or restarting cuts off every agent using the proxy for a moment, on every machine.

  arbor core
  arbor core restart                     (prints the plan)
  arbor core restart --yes
  arbor core install                     (the latest release)
",
    ),
    (
        "archive",
        "arbor archive
arbor archive export --out <folder> [--project <name>] [--since <span>] [--machine <name>] [--all-versions]

The session archive: where its store is, how much it holds and when it last collected.

export puts kept sessions back together in a new or empty folder: one folder per session, named for when it was last
active, its machine, branch and id, holding its files as the agent wrote them and a session.json with its machine,
project, branch and commit. export.json lists them all. Each file is its newest version; --all-versions adds the
older ones beside it (main.v12.jsonl).

--project takes the repository as owner/name or just its name, or a checkout folder's name for one with no remote.
A session's project is known once Arbor has read its transcript. --since takes 12h, 30d, 2w or a date like
2026-09-01. The folder is on this Mac, and the transcripts in it aren't encrypted.

  arbor archive
  arbor archive export --project ledger --since 30d --out ~/exports/ledger
  arbor archive export --machine cam-mbp --since 2026-09-01 --out /Volumes/Backup/sessions
",
    ),
    (
        "query",
        "arbor query \"<select …>\" [--limit <rows>] [--full]
arbor query --saved [<name>]
arbor query --tables

One SELECT over the session archive's analytics tables: every message, model call, tool call, tool result, shell
command, hook run and file touched in the kept Claude Code, Codex, Pi and OpenClaw sessions. The tables are there once
analytics is on in Settings › Session Archive, and fill in at each check. The SQL is DuckDB's.

--saved lists questions that come ready to ask (speed and cost by model, tool error rates, how agents use the shell, who
started the work, how linked pull requests ended up),
and --saved with a name runs one. With --json the list has each one's SQL, to change and run yourself.

--tables lists each table with its columns. Every row says where it came from: agent, machine, source (the kept file),
line, ts, day and session_id. day is the UTC date, and narrowing by it keeps a query fast.

A session kept more than once (an earlier copy in a backup, or one that carried on from another) is counted once: a
table leaves out the lines that were read before from another file. The same table with _all after its name
(lines_all, requests_all) has them too, with a repeat column that marks them.

In messages, kind = 'prompt' is what went to the model under the user's name. meta marks the ones that start no turn
(an agent's own caveats and notices, the context Codex adds, the task a Claude Code subagent was handed), so
`kind = 'prompt' AND meta IS NOT TRUE` is the prompts a session was sent; sessions and turns count those. origin says
who sent one, where the transcript does: person, program (an SDK or a one-off run), subagent (a Codex subagent's
thread), schedule or agent. trigger is the agent's own word for it. `origin = 'person'` is what someone typed.

proxy_requests is what Arbor's proxy saw of each request, from its own records: provider, account (the proxy's index
for it), model, latency_ms, ttft_ms, tokens, whether it failed, and its cost in dollars at today's prices. It joins
the tables above on session_id; a Claude Code subagent's request has an id of its own there, and its session's in
parent_session_id. sessions counts those in its cost.

pull_request_links is each pull request a session said it worked on (Claude Code writes that down; the others
don't), and pull_request_checks is what GitHub said of one each time Arbor asked. pull_requests has each linked
pull request once with how it last stood: state (open, merged, closed, or nothing until GitHub has been asked),
merged, review, checks and how many sessions linked to it. It joins pull_request_links on lower(repository) and
number.

Five more names are worked out from the tables. sessions is one row a session: when it ran, where, its model, tokens,
tool calls, errors and cost. turns is one row a prompt, with its origin and what it led to before the next one:
requests, tokens, tool calls and elapsed_ms. tools is one row a tool call with how it ended: is_error, exit_code, duration_ms where
the agent wrote it down, and elapsed_ms from the call to its result. commands has each shell command with its exit
code. speed is tokens_per_second for each request that streamed a reply, from its first token to its last.

Only a SELECT is ever run; the tables can't be changed from here. An answer holds 200 rows unless --limit says
otherwise (10,000 at most), and text longer than 2,000 characters is cut unless --full. With Everything kept, an
answer that selects text holds what was said in those sessions: prompts, replies, commands and their output.

  arbor query --tables
  arbor query --saved
  arbor query --saved shell-habits
  arbor query \"SELECT model, count(*) AS calls, sum(output) AS output FROM requests WHERE day >= '2026-10-01' GROUP BY ALL ORDER BY calls DESC\"
  arbor query \"SELECT program, count(*) AS runs FROM commands GROUP BY ALL ORDER BY runs DESC\" --limit 20
  arbor query \"SELECT tool, count(*) AS calls, avg(is_error::INT) AS failed, median(elapsed_ms) AS ms FROM tools GROUP BY ALL ORDER BY calls DESC\" --json
  arbor query \"SELECT agent, day, count(*) AS sessions, sum(output) AS output, sum(cost) AS cost FROM sessions WHERE day >= '2026-10-01' GROUP BY ALL ORDER BY day\"
  arbor query \"SELECT model, count(*) AS replies, median(tokens_per_second) AS tokens_per_second FROM speed WHERE day >= '2026-10-01' GROUP BY ALL ORDER BY replies DESC\"
",
    ),
    (
        "settings",
        "arbor settings
arbor settings get <name>
arbor settings set <name> <value>
arbor settings unset <name>

Arbor's saved settings, by name. A value is read as JSON when it can be.

  arbor settings
  arbor settings get arbor.routing-auto.v1
",
    ),
    (
        "commands",
        "arbor commands [filter]

Everything arbor can call, with its arguments and whether it reads, changes or asks first.

  arbor commands
  arbor commands machine
",
    ),
    (
        "call",
        "arbor call <command> [name=value…] [--args JSON]

Calls any command from arbor commands directly and prints its answer as JSON. Values are read as JSON when they can
be; dashed names become the app's names (window-ms is windowMs). One that asks first needs --yes.

  arbor call get_machine_health passive=true
  arbor call get_usage_overview --args '{\"range\":\"7d\"}'
",
    ),
    (
        "watch",
        "arbor watch [event…]

Prints Arbor's events as they happen, every one or just those named, until stopped.

  arbor watch
  arbor watch saved-store-changed --json
",
    ),
    (
        "mcp",
        "arbor mcp [--read-only]

Serves Arbor to an agent over MCP on stdin and stdout. Changes that ask first need confirm: true from the agent;
--read-only leaves out every change.

  arbor mcp
  arbor mcp --read-only
",
    ),
    (
        "skill",
        "arbor skill
arbor skill install

Prints the skill that teaches agents arbor, or puts it in this Mac's skill store (~/.agents/skills) and each Claude
Code home with Sync on. Each copy is backed up first, so Sync › Repo › History can undo it.

  arbor skill
  arbor skill install
",
    ),
    (
        "install",
        "arbor install

Links arbor into ~/.local/bin, pointing at the Arbor in Applications.

  arbor install
",
    ),
    (
        "doctor",
        "arbor doctor

Checks that arbor can reach Arbor: the socket, the app's answer and its window.

  arbor doctor
",
    ),
    ("version", "arbor version\n\nThe version of arbor, which is Arbor's.\n\n  arbor version\n"),
];

/// The help for a command, by its first word.
pub(crate) fn topic(command: &str) -> Option<&'static str> {
    TOPICS.iter().find(|(name, _)| *name == command).map(|(_, text)| *text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_command_in_the_list_has_its_own_help() {
        for (name, text) in TOPICS {
            assert!(text.starts_with(&format!("arbor {name}")), "{name}'s help starts with its usage");
            assert!(super::super::client::HELP.contains(&format!("\n  {name}")), "{name} is in arbor help");
        }
        for line in super::super::client::HELP.lines().filter(|line| line.starts_with("  ") && !line.starts_with("   ")) {
            let Some(name) = line.split_whitespace().next() else { continue };
            if !name.starts_with('-') && name != "help" {
                assert!(topic(name).is_some(), "arbor help {name} has a topic");
            }
        }
    }
}
