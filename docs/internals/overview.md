# How Arbor fits together

Arbor is a Tauri 2 app. The webview (React, in `src/`) never touches files, processes or the network itself: it calls
Rust commands through `invokeCommand`, and the Rust side (`src-tauri/src/`) runs the core, edits its config, keeps
SQLite databases and reaches other machines over SSH. The `arbor` command line talks to the running app over a socket
and runs the same commands, so the window and the CLI never disagree.

## The core

CLIProxyAPI ("the core") is a separate Go program Arbor downloads from GitHub (pinned in `core-version.txt`, its
archives' SHA-256 in `core-sha256.txt`; change both with `scripts/pin-core.sh`), starts
and updates (`core_runtime.rs`). Arbor reads and changes its state through the core's management API
(`management_api.rs`) and its `config.yaml` (`core_config/`).

- config.yaml owns the core's settings. Arbor's config.toml keeps only Arbor's own settings, the plaintext management
  key, client key names filed by fingerprint, and paused keys (`core_config/ownership.rs`). Never copy a core setting
  into config.toml.
- A start only adds the management key and a missing port to an existing config.yaml; it never writes Arbor's values
  over it. A save changes config.yaml and reads it back into memory.
- Every write to config.yaml, aliases included, patches the file under `lock_core_config_file`, never through the
  core's config API, and puts a setting only at its v8 path, removing the old spelling in the same edit.
- An app update leaves the core running and the new version adopts it.
- The management key goes only to a core that's Arbor's (started, adopted, or running from its install folder), so
  every HTTP request that carries it gets its URL from `management_endpoint`, which refuses otherwise, and the usage
  feed connects only once `current_core_status` says the core is ready. A stopped core's port is anyone's to listen
  on, and the key never changes on its own.

## usage.db

`usage.rs` and `usage/` record every request, machine, session and setup scan in SQLite.

- Tables come only from the ordered steps in `usage/schema.rs`, run once a launch before anything reads. A new table,
  column or index is a new step at the end of `STEPS`, never a `CREATE` or `ALTER` beside the queries. Tests open
  `schema::test_database()`.
- A write to the records takes `lock_usage_writes()` and reports what changed through `publish_record_changes`, which
  moves the running count and reloads open views.
- Every screen that lists sessions reads through `usage/session_read.rs` (`select_sessions`, then
  `complete_sessions`), so the numbers agree everywhere.

## Limit forecast

The headline's pace color and the forecast on Accounts › Limits both play a provider's pool forward through
`services/poolSimulation.ts`, so the color can't say a pool lasts while the chart shows it running dry. A pool counts as
dry only when every account in use is, since the proxy moves on when one empties.

Both spend the account whose window resets soonest first, as the account order on Settings › Routing does. An account
holding a reset that lapses before its window resets may be worth spending ahead of its turn, when only that gets it to
its limit in time to use the reset (`useBy` in the simulation, `aheadOfLapse` in `services/quotaRouting.ts`). That is
only ever suggested: the forecast's advice says so and the account order points the account out, while what the
forecast draws and what automatic order applies keep every account in its turn. The order moves it only with "Use up
accounts with a reset about to lapse first" turned on. The two make the same call, so change them together.

A window can sit inside a wider one: a Claude model's weekly limit inside the weekly limit for every model, so work on
that model stops when either is empty. Whatever counts a pool by such a window (the headline, the sidebar and alerts,
the forecast and the history it learns from, the account order, the note about capacity resetting unused) reads it
through `services/limitWindows.ts`: the lower of the two, back at the reset of whichever holds it. Reading the model's
row by itself promises capacity that can't be spent. The ties are read from the windows' labels, since a provider's
reply says nothing of them and labels are what saved choices and the limit history are keyed by. The simulation plays
the pair as one limit, so once the window that holds an account resets it's taken as full, though the other may still
hold it lower.

Spend is read from the limit history as drops between readings of one cycle. The history and the pace hold every
account that was in use at the time, whatever it is now: demand that went to an account since paused at its cap or
removed was still demand, and dropping it would rewrite the past and slow the pace each time one pauses. Only the
stretches an account spent shelved (turned off by hand) are left out of both. `services/accountShelf.ts` reads those from
the account list rather than from each way of turning an account off, so the command line, Sign-ins and the core's own
files all count; an account already off before the shelf was kept counts as shelved for all of its history. A shelved
account is out of the headline and the forecast, and the command line names it shelved with its reason, so an agent
doesn't read its limits as spare room. An account sitting at 0% shows no drop, so hours the pool spent dry are left out
of the pace rather than read as no demand. An account paused at its cap is in the pool's capacity but not what's left:
its reading is a reserve until Arbor turns it back on, and the projection counts it from then. Advice only ever
suggests a reset. Claims stay behind the confirmation on Accounts, and nothing in the forecast spends one.

A reset is suggested for the moment the whole pool runs dry, never for when one account does: until then the proxy
has somewhere else to go, and a reset spent sooner refills capacity the other accounts would have covered, some of
which then lapses unused at their own resets. Only a reset that lapses first is spent sooner, just before it lapses.
The projection is always drawn with no reset spent, the plan as a fainter line beside it, and the "reset ready" alert
waits for the same moment: the provider's other accounts out on that limit too.

The chart names a reset only when Arbor used it: the first limit reading after it carries its kind (`reset_used`), put
there by the window. Anything else that raises an account before its window resets, a reset used in another app
included, is drawn as an early refill, because the readings can't tell those apart.

## Routing

The core picks a request's account itself: the highest priority with a usable credential that serves the model. Arbor
never sees a request before it's routed, so everything it decides about routing it sets as the core's own settings
after each limit refresh: priorities (automatic order), turning an account off (caps), and per-account
`excluded_models`. A reserve for an extra model only some accounts have is the last of these: at its reserve an
account gets every other model excluded (fenced), and the exclusions come off when it lends the reserve or resets.
Arbor only ever takes back the rules it added (`added` in the access store). Client keys are plain strings in the core,
not tied to accounts, so no routing can be set per machine. Each automatic change goes on Accounts › Routing's log.

When a provider says an account is at its limit, the core rests it until the reset time it saw then, and nothing
refilling the limit sooner ends that rest. So Arbor tells the core to drop it (`/reset-quota`, which only clears the
core's own state) after a reset it used itself, and when an account it saw with a limit out reads some left on every
limit while the rest still runs. It never drops a rest on an account whose limits didn't read out: the provider then
knows of a limit the readings don't show, and the core would only take the rest again.

## Processes

macOS hands a child process every file that isn't close-on-exec, and a long-lived child such as the core would hold
Arbor's files open. So every process starts through `configure_helper_command` (tokio: ssh, sh, git, ping) or
`configure_background_command` (std: the core, the update helper, `open`, anything that can outlive the call). Links and
files open through `system_open::open_with_system`; tauri-plugin-opener's `open_url` and `open_path` never reap the
`open` they start.

## The hidden window

Closing the window leaves the monitors running. The webview is still part of the background service (alerts,
caps, limits, tray rows, the pools' report, the CLI's window actions all run in the monitors `AppRoot.tsx` mounts beside
the app, `App.tsx`). So:

- Anything that must keep going while nobody looks belongs in a monitor, never in a page. Half a minute after the
  window is closed or minimized (five when it's only covered) the open page rests: the content area renders nothing
  until the window shows, then the same view mounts again (`services/pageRest.ts`). A page holds that off only while
  it has unsaved edits (`useUnsavedChanges`), a dialog open, or a spinner or refresh showing.
- Reloading a page can leave its WebKit heap and drawing surfaces in place. After two minutes closed to the tray,
  Arbor stages a new hidden webview (`window_rest.rs`). It must reach the handoff before the old one retires;
  only one runs monitors. Reopening, pending CLI work or a page hold cancels the transfer. Target the active label,
  not `main`: the two labels alternate. A minimized window keeps its identity and uses a navigation after half an
  hour, also the fallback if a replacement can't be made. A covered window does neither.
- A silent launch or replacement starts only the monitors; `App.tsx` loads on reveal, at the previous view.
  On the Mac, this hidden window starts at minimum size to avoid reserving a display's worth of backing surfaces.
  Ignore its resize events until reveal restores the user's size, including if they quit while it is still hidden.
  A monitor must pick up from what's saved, not from memory: anything it alone keeps that would
  re-alert or restart a countdown is saved, carried over (`carryOverReload`), or holds the reload while it lasts
  (`holdReload`, as an alert going out, a CLI answer, a cap being applied and a queued update do). The page's own
  holds are the ones above.
- `backgroundThrottling` is off, so WebKit never slows a hidden page's timers. A monitor's check that runs more often
  than once a minute goes through `pacedInterval` or `throttleWaitMs` (`services/hiddenPace.ts`), which hold it to
  once a minute while hidden; alerts and the tray stay within that. History and decorative animation also rest while visible but unfocused; focus runs one catch-up.

## The first screen

The window shows before any of the app's script runs, on a static copy of the shell in `index.html`, and React's first
commit replaces it with the same picture. What someone changing the shell or Home needs to know:

- The build renders `src/boot/BootShell.tsx` into `#root` (vite.config.js, `bootShell()`). Its classes come from
  `components/sidebar/shellParts.ts` and Home's waiting skeletons from `components/homeSkeletons.tsx`, the same ones
  the real shell and Home use. A class written straight into the real shell instead drifts; `tests/bootShell.test.tsx`
  compares the markup, and `bun run perf` gates the handoff at 0 px moved and 0 pixels changed.
- Home shows those skeletons until it knows whether the core is running and the board is read, so React's first
  frame matches the static one. How many rows comes from `arbor.boot.v1` (`src/boot/bootState.ts`): counts only,
  written as Home loads. Anything else the first screen needs must be in the window's storage before the page loads;
  the app's own settings aren't readable yet.
- `src/boot/bootHead.ts` and `bootPaint.ts` are inlined into the page, so they import nothing that reaches a store or
  Tauri (that's why `sidebarLayoutRules.ts` and `sidebarTree.ts` hold no store). `bootPaint.ts` reads layout only in
  its first frame: a read while the page is parsing lays the whole page out early, and again after its changes.
- It sends `frontend_ready` itself; Rust shows the window on the first call and ignores the rest.

## What loads at launch

Home, the sidebar and the monitors load with the app; everything else loads when it's first used.

- A page's code loads as someone points at or focuses a link to it, or as its palette row lights up
  (`src/pageModules.ts`): give an element that opens a page `prefetchAttribute(view)`. Going to a page waits for its
  code (`arriveWhenLoaded`) rather than suspending, because React holds a suspended page back for 300 ms; a dialog that
  loads on first open (`components/dialogsWhenOpened.tsx`) mounts once its code is in, for the same reason. Only code
  that loads with `App.tsx` imports `src/pageModules.ts`: reached from the monitors' side, it lets the pages load without
  the app, and the build splits the app's code into dozens of shared pieces.
- The UI's strings are one typed table (`src/i18n/locales/en.ts`), which dev and the tests read whole. A build ships
  only the strings the launch's code names, and every lazily loaded module brings the ones its own code names
  (`scripts/vite-split-strings.mjs`). So a key built in code keeps a fixed start, `` t(`status.indicator.${x}`) ``,
  and never starts with a variable: the build can't tell which strings that needs, and the screen would show the raw
  key in a build only. An `import()` names its module as a string, or the build stops.

## Where to read more

- [Navigation](navigation.md): the sidebar tree, views, and old view ids that still have to land.
- [Commands and types](native-commands.md): `invokeCommand`, generated types, `CommandError`.
- [Machines](machines.md): scripts over SSH, guarded writes, agent homes, automations and pools.
- [Projects and machines in the setup repo](projects-and-machines.md): where each project goes on each machine, and the layers over the global setup.
- [Session archive](session-archive.md): the one place transcript bytes are kept.
- [Command line](cli.md): `arbor` and `arbor mcp`.
- [Compute](compute.md): cloud sandboxes, read-only, hidden until a provider is connected.
