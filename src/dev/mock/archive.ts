/** The browser mock's answers for the session archive: its store and copies, the machines and old backups it keeps, and its token counts. */
import type { ArchiveCommands } from '../../native/archive';
import type {
  AnalyticsAnswer,
  AnalyticsQuery,
  AnalyticsTable,
  ArchiveAnalyticsStatus,
  ArchiveCondition,
  ArchiveExport,
  ArchiveImport,
  ArchiveMachineRun,
  ArchiveSource,
  ArchiveStatus,
  ArchiveTotals,
  DayRow,
  FolderCheck,
  ImportHomeState,
  ImportPreview,
  ImportPreviewHome,
  LifetimeTokens,
  RecoveredDay,
  MonthRow,
} from '../../native/types';
import type { CommandAnswers } from './answers';
import { freshInstall, later, mockLog, now, params } from './scenario';

// A new install has no archive, and so no other machines, backups or counts in one.
const archiveScenario = params.get('archive') ?? (freshInstall ? 'off' : 'ok');

const archiveRoot = '/Volumes/Backup/arbor-session-archive.noindex';
// `?archive=own-disk`: kept on this Mac's own disk.
const OWN_DISK_ROOT = '/Users/cam/Arbor Session Archive.noindex';

// The other machines kept over SSH, by `?archiveMachines=` (listed at the top).
const archiveMachinesScenario = params.get('archiveMachines') ?? (freshInstall ? 'none' : 'some');
const archiveProjectsScenario = params.get('archiveProjects');
// `?archiveTrim=on`: Claude Code's homes trimmed to 30 days once kept, with each standing a home can have.
const archiveTrimScenario = params.get('archiveTrim');

/** Where each Claude Code home stands under `?archiveTrim=on` with `days`, or as trimming being off leaves it. */
function withTrim(sources: ArchiveSource[], days: number | null): ArchiveSource[] {
  // Two more homes on cam-mbp: one whose days Arbor has just set, and one Sync doesn't list, which Arbor can't change.
  const more: ArchiveSource[] = days === null ? [] : [
    { machine: 'cam-mbp', label: '~/.agent-app/homes/claude-review', agent: 'claude', files: 64, kept: 64, gone: 0, retentionDays: 36_500, trim: { kind: 'trimming', days } },
    { machine: 'cam-mbp', label: '~/.agent-app/homes/claude-scratch', agent: 'claude', files: 40, kept: 40, gone: 0, retentionDays: 36_500, trim: { kind: 'notManaged', policy: false } },
  ];
  return [...sources, ...more].map((source) => {
    if (source.trim?.kind === 'trimming' || source.trim?.kind === 'notManaged') return source;
    if (source.agent !== 'claude') return source;
    if (days === null) return { ...source, trim: null, retentionDays: source.retentionDays === 90 ? 90 : source.retentionDays === null ? null : 36_500 };
    if (source.label === '~/Library/Application Support/AcmeCode/claude') return { ...source, retentionDays: 90, trim: { kind: 'byHand', days: 90 } };
    if (source.label === '~/.agent-app/homes/claude-other') return { ...source, retentionDays: 36_500, trim: { kind: 'waiting', unkept: 3 } };
    if (source.machine === 'cedar-02') return { ...source, retentionDays: 36_500, trim: { kind: 'unconfirmed' } };
    return { ...source, retentionDays: days, trim: { kind: 'trimmed', days } };
  });
}

const fleetRuns = (share: number): ArchiveMachineRun[] => {
  if (archiveMachinesScenario === 'none' || share === 0) return [];
  // cam-mbp is this Mac, which the archive reads directly, so it never has an SSH pass of its own.
  return [
    { machine: 'cedar-02', at: now - 3 * 60_000, complete: true, error: null, lastOkAt: now - 3 * 60_000, retryAt: null },
    archiveMachinesScenario === 'new'
      ? { machine: 'ci-01', at: now - 3 * 60_000, complete: false, error: 'ssh: Could not resolve hostname ci-01: nodename nor servname provided', lastOkAt: null, retryAt: null }
      // Timing out every pass since, so it's tried less often.
      : { machine: 'ci-01', at: now - 3 * 60_000, complete: false, error: 'ssh: connect to host ci-01 port 22: Operation timed out', lastOkAt: now - 20 * 60 * 60_000, retryAt: now + 37 * 60_000 },
  ];
};

const fleetHomes = (share: number): ArchiveSource[] => archiveMachinesScenario === 'none' || share === 0 ? [] : [
  { machine: 'cedar-02', label: '~/.claude', agent: 'claude', files: 3480, kept: 3480, gone: 41, retentionDays: 36_500, trim: null },
  { machine: 'cedar-02', label: '~/.codex', agent: 'codex', files: 925, kept: 925, gone: 0, retentionDays: null, trim: null },
  // ci-01 was never reached under `?archiveMachines=new`, so nothing of its is kept.
  ...(archiveMachinesScenario === 'new' ? [] : [{ machine: 'ci-01', label: '~/.codex', agent: 'codex', files: 666, kept: 640, gone: 0, retentionDays: null, trim: null }]),
];
const DESKTOP = '~/Library/Application Support/Claude/local-agent-mode-sessions';
const archiveHomes = (share: number): ArchiveSource[] => [
  { machine: 'cam-mbp', label: '~/.claude', agent: 'claude', files: 5210, kept: Math.round(5210 * share), gone: share > 0 ? 214 : 0, retentionDays: 36_500, trim: null },
  { machine: 'cam-mbp', label: '~/.codex', agent: 'codex', files: 1810, kept: Math.round(1810 * share), gone: share > 0 ? 12 : 0, retentionDays: null, trim: null },
  { machine: 'cam-mbp', label: '~/.agent-app/homes/claude-other', agent: 'claude', files: 912, kept: Math.round(912 * share), gone: 0, retentionDays: null, trim: null },
  { machine: 'cam-mbp', label: '~/Library/Application Support/AcmeCode/claude', agent: 'claude', files: 12, kept: Math.round(12 * share), gone: 0, retentionDays: null, trim: null },
  // Claude's desktop app: an audit log for each local session, and each session's own Claude Code home.
  { machine: 'cam-mbp', label: `${DESKTOP}/acct/org`, agent: 'claude-desktop', files: 96, kept: Math.round(96 * share), gone: 0, retentionDays: null, trim: null },
  ...Array.from({ length: 3 }, (_, n): ArchiveSource => ({ machine: 'cam-mbp', label: `${DESKTOP}/acct/org/local_${n}/.claude`, agent: 'claude', files: 12 + n, kept: Math.round((12 + n) * share), gone: 0, retentionDays: null, trim: null })),
  ...fleetHomes(share),
];

const archiveTotals = (share: number): ArchiveTotals => ({
  sessions: Math.round(3120 * share), versions: Math.round(3388 * share), files: Math.round(7932 * share),
  storedBytes: Math.round(2.1e9 * share), rawBytes: Math.round(14.6e9 * share), growing: share > 0 ? 6 : 0, pendingBytes: share > 0 ? 3_100_000 : 0,
});

// Old backups taken into the archive, by `?imports=` (listed at the top).
const analyticsScenario = params.get('analytics') ?? 'off';
const importsScenario = params.get('imports') ?? (freshInstall ? 'none' : 'some');

const importPreviewScenario = params.get('importPreview') ?? 'found';

function mockArchiveImports(scenario: string): ArchiveImport[] {
  if (scenario === 'off' || scenario === 'empty' || importsScenario === 'none') return [];
  const started = now - 3 * 86_400_000;
  return [
    {
      id: 3, path: '/Volumes/Backup/Mac backups/old-mac', machine: 'cam-mbp', machines: ['cam-mbp'], homes: 5,
      files: importsScenario === 'starting' ? 0 : 9_034, kept: importsScenario === 'starting' ? 0 : 3_702, sessions: importsScenario === 'starting' ? 0 : 1_880,
      addedAt: now - 20 * 60_000, finishedAt: null, connected: importsScenario !== 'away', failures: 0, error: null,
    },
    {
      id: 2, path: '/Volumes/Backup/Old files/dot-claude', machine: 'cam-mbp', machines: ['cam-mbp'], homes: 1,
      files: 12_480, kept: importsScenario === 'failed' ? 12_477 : 12_480, sessions: 1_618, addedAt: started, finishedAt: started + 41 * 60_000, connected: true,
      failures: importsScenario === 'failed' ? 3 : 0, error: importsScenario === 'failed' ? 'Couldn’t read a session file: Permission denied (os error 13)' : null,
    },
  ];
}

function mockImportPreview(path: string): ImportPreview {
  const user = `${path}/old-mac/filesystem/Users/cam`;
  const home = (agent: string, root: string, files: number, sessions: number, state: ImportHomeState = 'new', layout = 'home'): ImportPreviewHome =>
    ({ agent, root, layout, state, files, bytes: files * 410_000, sessions });
  const homes = importPreviewScenario === 'none' ? [] : importPreviewScenario === 'kept'
    ? [home('claude', `${path}/dot-claude`, 0, 0, 'imported'), home('claude', '/Users/cam/.claude', 0, 0, 'live')]
    : importPreviewScenario === 'others'
    ? [
        home('openclaw', `${path}/openclaw-agents/main`, 14_061, 6_904, 'new', 'openclaw'),
        home('codex', `${path}/openclaw-agents/main/agent/codex-home`, 4_737, 4_737),
        home('claude-desktop', `${path}/local-agent-mode-sessions/acct/org`, 915, 915, 'new', 'claude-desktop'),
      ]
    : [
        home('codex', `${path}/old-codex/.codex`, 1_240, 1_238),
        home('codex', `${user}/.codex`, 4_517, 4_517),
        home('codex', `${user}/.codex-2`, 210, 210),
        home('claude', `${user}/.agent-tool/profiles/work2`, 2_925, 331),
        home('claude', `${user}/.agent-app/homes/claude-other`, 9_312, 1_024),
      ];
  const fresh = homes.filter((entry) => entry.state === 'new');
  return {
    path,
    homes,
    sessions: fresh.length ? 6_120 : 0,
    newSessions: fresh.length ? 4_517 : 0,
    files: fresh.reduce((sum, entry) => sum + entry.files, 0),
    bytes: fresh.reduce((sum, entry) => sum + entry.bytes, 0),
    firstAt: fresh.length ? new Date(2026, 0, 6).getTime() : null,
    lastAt: fresh.length ? new Date(2026, 6, 1).getTime() : null,
    partial: importPreviewScenario === 'partial',
    machines: ['cam-mbp', 'cedar-02', 'ci-01'],
  };
}

function mockArchiveStatus(scenario: string): ArchiveStatus {
  const share = scenario === 'empty' ? 0 : scenario === 'catching-up' ? 0.41 : 1;
  const connected = scenario !== 'missing' && scenario !== 'foreign';
  if (scenario === 'off') {
    return {
      state: 'off', archiveId: null, main: null, sources: [], machines: [], imports: [], totals: archiveTotals(0),
      running: false, lastPassAt: null, nextPassAt: null, lastError: null, failingSince: null, paused: false, gentle: false, otherMachines: true, machineOverrides: {}, projectOverrides: {}, warnings: [],
      analytics: mockArchiveAnalytics('off'), trimDays: null,
    };
  }
  // A missing drive was last reached yesterday, so its alert and banner show; another folder in its place, 3 hours ago.
  const lastSeenAt = now - (scenario === 'missing' ? 26 * 60 : scenario === 'foreign' ? 3 * 60 : 3) * 60_000;
  const conditions: Record<string, ArchiveCondition> = {
    empty: 'catching-up', 'catching-up': 'catching-up', missing: 'main-missing', noowners: 'ok', foreign: 'foreign', error: 'error', paused: 'paused',
  };
  const state = conditions[scenario] ?? 'ok';
  return {
    state,
    archiveId: 'mock-archive',
    main: scenario === 'own-disk'
      ? { root: OWN_DISK_ROOT, connected, mountPoint: '/', freeBytes: 212_000_000_000, noowners: false, lastSeenAt }
      : { root: archiveRoot, connected, mountPoint: connected ? '/Volumes/Backup' : null, freeBytes: connected ? 1_240_000_000_000 : null, noowners: scenario === 'noowners', lastSeenAt },
    sources: archiveTrimScenario === 'on' ? withTrim(archiveHomes(share), 30) : archiveHomes(share),
    machines: fleetRuns(share),
    imports: mockArchiveImports(scenario),
    totals: archiveTotals(share),
    running: scenario === 'empty',
    lastPassAt: scenario === 'empty' ? null : now - 3 * 60_000,
    nextPassAt: now + 2 * 60_000,
    lastError: scenario === 'error' ? 'Couldn’t list the agent homes: find: /Users/cam/.codex/sessions: Operation not permitted' : null,
    failingSince: scenario === 'error' ? now - 2 * 60 * 60_000 : null,
    paused: scenario === 'paused',
    gentle: false,
    otherMachines: archiveMachinesScenario !== 'off',
    // `?archiveMachines=own`: ci-01 is left out whatever All machines says.
    machineOverrides: archiveMachinesScenario === 'own' ? { ci01: false } : {},
    // `?archiveProjects=sample`: cam/billing left out everywhere, and cam/arbor left out on ci-01 alone.
    projectOverrides: archiveProjectsScenario === 'sample'
      ? { 'cam/billing': { all: false, machines: {} }, 'cam/arbor': { all: null, machines: { ci01: false } } }
      : {},
    warnings: scenario === 'noowners' ? ['noowners'] : scenario === 'own-disk' ? ['own-disk'] : [],
    analytics: mockArchiveAnalytics(analyticsScenario),
    trimDays: archiveTrimScenario === 'on' ? 30 : null,
  };
}

const ANALYTICS_ROWS = 4_218_930;
const ANALYTICS_BYTES = 312_000_000;

/** `?analytics=`: see the list at the top of mockTauri.ts. */
function mockArchiveAnalytics(scenario: string): ArchiveAnalyticsStatus {
  const off: ArchiveAnalyticsStatus = { enabled: false, detail: 'everything', engineReady: false, engineBytes: 19_169_633, rows: 0, bytes: 0, versionsLeft: null, setAside: 0, resetting: false, lastError: null };
  const on: ArchiveAnalyticsStatus = { ...off, enabled: true, engineReady: true, rows: ANALYTICS_ROWS, bytes: ANALYTICS_BYTES, versionsLeft: 0 };
  switch (scenario) {
    case 'on': return on;
    case 'numbers': return { ...on, detail: 'numbers', bytes: 41_000_000 };
    case 'reading': return { ...on, rows: 1_204_500, bytes: 96_000_000, versionsLeft: 1_840 };
    case 'new': return { ...on, rows: 0, bytes: 0, versionsLeft: null };
    case 'error': return { ...on, lastError: 'The query engine stopped while writing tables (IO Error)' };
    case 'unreadable': return { ...on, setAside: 2 };
    case 'kept': return { ...on, enabled: false };
    case 'unavailable': return { ...off, engineBytes: null };
    default: return off;
  }
}

function mockFolderCheck(path: string): FolderCheck {
  // `/Users/…` and `/Library/…` are on this Mac's own disk, which can hold an archive but says so.
  const ownDisk = path.startsWith('/Users') || path.startsWith('/Library');
  const kind = path.includes('existing') || path.includes('moved') ? 'archive'
    : path.includes('photos') ? 'not-empty'
    : ownDisk || path.startsWith('/Volumes/Backup/') ? 'empty'
    : 'missing';
  const onDrive = kind === 'empty' || kind === 'archive' || kind === 'not-empty';
  return {
    kind,
    ownDisk,
    freeBytes: !onDrive ? null : ownDisk ? 212_000_000_000 : 1_240_000_000_000,
    mountPoint: !onDrive ? null : ownDisk ? '/' : '/Volumes/Backup',
    noowners: onDrive && !ownDisk,
    archiveId: kind !== 'archive' ? null : path.includes('moved') ? String(archiveStatus.archiveId ?? 'another-archive') : 'another-archive',
  };
}

// Built after `now`, which the archive's pass times are measured from.
let archiveStatus = mockArchiveStatus(archiveScenario);

// Usage › All time: what the archive has counted, by `?tokens=` (listed at the top).
const tokensScenario = params.get('tokens') ?? 'done';

// Claude Code's own count on days whose transcripts are gone, by `?recovered=` (listed at the top).
const recoveredScenario = params.get('recovered') ?? (freshInstall ? 'none' : 'some');

/**
 * cedar-02 and cam-mbp have a stretch six weeks back whose transcripts were cleared before the archive
 * kept them, and cam-mbp has days from before the year counted with only a count of sessions.
 */
function mockRecovered(): Pick<LifetimeTokens, 'recovered' | 'recoveredOverlap'> {
  if (recoveredScenario === 'none') return { recovered: [], recoveredOverlap: { claudeCode: 0, transcripts: 0 } };
  const pad = (value: number) => String(value).padStart(2, '0');
  const ago = (days: number) => {
    const day = new Date(now);
    day.setDate(day.getDate() - days);
    return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
  };
  const recovered: RecoveredDay[] = [
    ...Array.from({ length: 10 }, (_, n): RecoveredDay => ({ day: ago(52 - n), machine: 'cedar-02', tokens: Math.round((0.55 + 0.45 * Math.abs(Math.sin(n * 7.1))) * 1.5e9), sessions: 3 + (n % 4) })),
    ...Array.from({ length: 7 }, (_, n): RecoveredDay => ({ day: ago(48 - n), machine: 'cam-mbp', tokens: Math.round((0.5 + 0.5 * Math.abs(Math.sin(n * 3.3))) * 3.2e8), sessions: 1 + (n % 3) })),
    ...Array.from({ length: 29 }, (_, n): RecoveredDay => ({ day: ago(480 - n * 3), machine: 'cam-mbp', tokens: 0, sessions: 1 + (n % 5) })),
  ];
  return { recovered: recovered.sort((left, right) => left.day.localeCompare(right.day)), recoveredOverlap: { claudeCode: 176_400_000_000, transcripts: 100_200_000_000 } };
}

/** Every call is cam-mbp's, so narrowing to another machine leaves its homes and Claude Code's own days. */
function mockLifetimeTokens(machine = ''): LifetimeTokens {
  const archived = archiveScenario !== 'off';
  const counted = archived && archiveScenario !== 'empty' && tokensScenario !== 'waiting';
  // Who made the calls, and in which months: an older Claude model hands over to a newer one in May.
  const makers = [
    { home: '~/.claude', agent: 'claude', model: 'claude-opus-4-6', weight: 0.46, until: '2026-05' },
    { home: '~/.claude', agent: 'claude', model: 'claude-opus-5-5', weight: 0.5, from: '2026-05' },
    { home: '~/.claude', agent: 'claude', model: 'claude-haiku-4-5-20251001', weight: 0.03 },
    { home: '~/.agent-app/homes/claude-other', agent: 'claude', model: 'claude-sonnet-5', weight: 0.14, from: '2026-02' },
    { home: '~/.codex', agent: 'codex', model: 'gpt-5.5-codex', weight: 0.2, until: '2026-07' },
    { home: '~/.codex', agent: 'codex', model: 'gpt-6-sol', weight: 0.24, from: '2026-07' },
    { home: '~/.codex', agent: 'codex', model: '', weight: 0.004 },
    // An OpenClaw agent's own calls, from an old backup.
    { home: '/Volumes/Backup/Old files/openclaw-agents/main', agent: 'openclaw', model: 'gpt-5.5', weight: 0.01, from: '2026-04', until: '2026-06' },
  ];
  const months = new Map<string, MonthRow>();
  const days: DayRow[] = [];
  const pad = (value: number) => String(value).padStart(2, '0');
  const start = new Date(new Date(now).getFullYear() - 1, new Date(now).getMonth(), 1);
  for (let day = new Date(start), index = 0; day.getTime() <= now; day.setDate(day.getDate() + 1), index += 1) {
    const key = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
    const month = key.slice(0, 7);
    // Use grows through the year, dips at weekends and wobbles from day to day.
    const scale = (0.35 + (index / 365) * 1.3) * (day.getDay() === 0 || day.getDay() === 6 ? 0.45 : 1) * (0.75 + 0.5 * Math.abs(Math.sin(index * 12.9898)));
    const today: DayRow = { day: key, calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
    for (const maker of makers) {
      if ((maker.from && month < maker.from) || (maker.until && month > maker.until)) continue;
      const tokens = 2.6e9 * scale * maker.weight;
      const codex = maker.agent === 'codex';
      const counts: Record<Exclude<keyof DayRow, 'day'>, number> = {
        calls: Math.round(tokens / 118_000),
        input: Math.round(tokens * (codex ? 0.05 : 0.004)),
        cacheWrite: Math.round(tokens * (codex ? 0.003 : 0.045)),
        cacheRead: Math.round(tokens * (codex ? 0.93 : 0.94)),
        output: Math.round(tokens * (codex ? 0.017 : 0.011)),
        reasoning: codex ? Math.round(tokens * 0.009) : 0,
      };
      const rowKey = `${month}|${maker.home}|${maker.model}`;
      const row: MonthRow = months.get(rowKey) ?? { month, machine: 'cam-mbp', home: maker.home, agent: maker.agent, model: maker.model, calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
      for (const field of Object.keys(counts) as (keyof typeof counts)[]) {
        row[field] += counts[field];
        today[field] += counts[field];
      }
      months.set(rowKey, row);
    }
    days.push(today);
  }
  const on = <T extends { machine: string }>(rows: T[]) => (machine ? rows.filter((row) => row.machine === machine) : rows);
  const own = !machine || machine === 'cam-mbp';
  const recovered = counted ? mockRecovered() : { recovered: [], recoveredOverlap: { claudeCode: 0, transcripts: 0 } };
  return {
    archived,
    months: counted ? on([...months.values()]) : [],
    days: counted && own ? days : [],
    sources: on(archived
      ? [
          ...archiveHomes(1).map((home) => ({ machine: home.machine, home: home.label, agent: home.agent, kind: 'home' })),
          ...mockArchiveImports(archiveScenario).filter((entry) => entry.finishedAt !== null).map((entry) => ({ machine: entry.machine, home: entry.path, agent: 'claude', kind: 'import' })),
        ]
      : []),
    recovered: on(recovered.recovered),
    recoveredOverlap: own ? recovered.recoveredOverlap : { claudeCode: 0, transcripts: 0 },
    versionsLeft: tokensScenario === 'counting' ? 214 : 0,
    bytesLeft: tokensScenario === 'counting' ? 3_240_000_000 : 0,
    lastError: tokensScenario === 'failed' ? 'Couldn’t read a kept chunk: No such file or directory (os error 2)' : null,
  };
}

/** Makes a new archive in an empty folder, or takes up the one a folder holds already. */
const openArchive = (command: 'create_session_archive' | 'use_session_archive', path: string) => {
  mockLog(command, { path });
  return later(700, () => {
    const check = mockFolderCheck(path);
    if (command === 'create_session_archive' && check.kind !== 'empty') throw 'That folder has other things in it. Choose an empty one.';
    // Finding a moved archive carries on with what it holds; a new or adopted one starts catching up.
    const found = archiveStatus.archiveId !== null ? 'ok' : 'empty';
    const { mountPoint, freeBytes, noowners, ownDisk } = check;
    archiveStatus = {
      ...mockArchiveStatus(found),
      main: { root: path, connected: true, mountPoint, freeBytes, noowners, lastSeenAt: Date.now() },
      warnings: [...(noowners ? ['noowners' as const] : []), ...(ownDisk ? ['own-disk' as const] : [])],
    };
    return archiveStatus;
  });
};

/** The session archive, its imports and the tokens it counts. */
export const archiveAnswers: CommandAnswers<ArchiveCommands> = {
  get_session_archive_health: () => {
    const { state, main, lastError, failingSince, running, nextPassAt } = archiveStatus;
    return { state, lastSeenAt: main?.lastSeenAt ?? null, lastError, failingSince, running, nextPassAt };
  },
  get_session_archive_status: () => archiveStatus,
  get_lifetime_tokens: (args) => mockLifetimeTokens(args.machine ?? ''),
  check_session_archive_folder: (args) => later(200, () => mockFolderCheck(args.path)),
  create_session_archive: (args) => openArchive('create_session_archive', args.path),
  use_session_archive: (args) => openArchive('use_session_archive', args.path),
  run_session_archive_now: () => {
    mockLog('run_session_archive_now', {});
    window.setTimeout(() => { archiveStatus = { ...archiveStatus, running: true }; }, 400);
    window.setTimeout(() => { archiveStatus = { ...archiveStatus, running: false, lastPassAt: Date.now(), nextPassAt: Date.now() + 5 * 60_000 }; }, 1500);
    return null;
  },
  set_session_archive_paused: (args) => {
    const { paused } = args;
    archiveStatus = { ...archiveStatus, paused, state: paused ? 'paused' : 'ok' };
    return archiveStatus;
  },
  set_session_archive_trim: (args) => {
    mockLog('set_session_archive_trim', args);
    archiveStatus = { ...archiveStatus, trimDays: args.days, sources: withTrim(archiveStatus.sources, args.days) };
    return archiveStatus;
  },
  save_session_archive_settings: (args) => {
    archiveStatus = { ...archiveStatus, gentle: args.gentle, otherMachines: args.otherMachines };
    return archiveStatus;
  },
  set_session_archive_machine: (args) => {
    const key = args.machine.toLowerCase().replace(/[^a-z0-9]/g, '');
    const machineOverrides = { ...archiveStatus.machineOverrides };
    if (args.keep === null) delete machineOverrides[key];
    else machineOverrides[key] = args.keep;
    archiveStatus = { ...archiveStatus, machineOverrides };
    return archiveStatus;
  },
  set_session_archive_project: (args) => {
    const key = args.project.trim().toLowerCase();
    const machine = args.machine?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? null;
    const current = archiveStatus.projectOverrides[key] ?? { all: null, machines: {} };
    const machines = { ...current.machines };
    if (machine !== null) {
      if (args.keep === null) delete machines[machine];
      else machines[machine] = args.keep;
    }
    const next = { all: machine === null ? args.keep : current.all, machines };
    const projectOverrides = { ...archiveStatus.projectOverrides };
    if (next.all === null && !Object.keys(machines).length) delete projectOverrides[key];
    else projectOverrides[key] = next;
    archiveStatus = { ...archiveStatus, projectOverrides };
    return archiveStatus;
  },
  reveal_session_archive: () => { mockLog('reveal_session_archive', {}); return null; },
  // Turning it on "downloads" the engine for a second and a half; `?analytics=download-fail` fails that instead.
  set_session_archive_analytics: (args) => {
    const before = archiveStatus.analytics;
    return later(args.enabled && !before.engineReady ? 1_500 : 150, () => {
      if (args.enabled && !before.engineReady && analyticsScenario === 'download-fail') throw 'Couldn’t download the query engine: error sending request';
      const remade = args.detail !== before.detail && before.rows > 0;
      archiveStatus = {
        ...archiveStatus,
        analytics: {
          ...before,
          enabled: args.enabled,
          detail: args.detail,
          engineReady: before.engineReady || args.enabled,
          ...(remade ? { rows: 0, bytes: 0, versionsLeft: null } : {}),
          ...(args.enabled && before.versionsLeft === null ? { versionsLeft: null } : {}),
        },
      };
      return archiveStatus;
    });
  },
  clear_session_archive_analytics: () => {
    archiveStatus = { ...archiveStatus, analytics: { ...archiveStatus.analytics, resetting: true } };
    window.setTimeout(() => {
      const { analytics } = archiveStatus;
      archiveStatus = { ...archiveStatus, analytics: { ...analytics, resetting: false, rows: 0, bytes: 0, lastError: null, versionsLeft: analytics.enabled ? 2_310 : null } };
    }, 2_000);
    return archiveStatus;
  },
  preview_session_import: (args) => {
    return later(importPreviewScenario === 'slow' ? 4_000 : 700, () => {
      if (importPreviewScenario === 'fail') throw 'That folder isn’t there.';
      return mockImportPreview(args.path);
    });
  },
  add_session_import: (args) => {
    mockLog('add_session_import', args);
    const { path } = args;
    const found = mockImportPreview(path).homes;
    const imports = archiveStatus.imports;
    const id = Math.max(0, ...imports.map((entry) => entry.id)) + 1;
    const machine = args.machine;
    const added = { id, path, machine, machines: [machine], homes: found.length, files: 0, kept: 0, sessions: 0, addedAt: Date.now(), finishedAt: null, connected: true, failures: 0, error: null };
    archiveStatus = { ...archiveStatus, imports: [added, ...imports] };
    // The next check lists it and keeps a first share.
    window.setTimeout(() => {
      archiveStatus = { ...archiveStatus, imports: archiveStatus.imports.map((entry) => entry.id === id ? { ...entry, files: 18_204, kept: 2_310, sessions: 540 } : entry) };
    }, 2_500);
    return archiveStatus;
  },
  // Only the command line queries; the mock answers every query with the same few counts, and none of what was said.
  read_session_analytics: (args): AnalyticsAnswer => {
    if (!archiveStatus.analytics.engineReady) throw 'The query engine isn’t on this Mac. Turning analytics on in Settings › Session Archive downloads it';
    const rows = [['Bash', 17_209], ['Read', 822], ['Edit', 366]].slice(0, args.limit ?? 200);
    return { columns: [{ name: 'tool', kind: 'VARCHAR' }, { name: 'calls', kind: 'BIGINT' }], rows, truncated: false, cutCells: 0, elapsedMs: 42 };
  },
  read_session_analytics_queries: (): AnalyticsQuery[] => [
    { name: 'tool-errors', about: 'Each tool’s calls and error rate', sql: 'SELECT tool, count(*) AS calls FROM tools GROUP BY tool' },
  ],
  read_session_analytics_tables: (): AnalyticsTable[] => [
    { name: 'requests', columns: [{ name: 'day', kind: 'day' }, { name: 'model', kind: 'text' }, { name: 'output', kind: 'number' }] },
    { name: 'tool_calls', columns: [{ name: 'day', kind: 'day' }, { name: 'tool', kind: 'text' }] },
  ],
  // Only the command line exports; the mock answers as an export of the request would.
  export_session_archive: (args): ArchiveExport => {
    mockLog('export_session_archive', args);
    if (archiveStatus.main === null) throw 'There’s no archive yet';
    const { out, project } = args.request;
    return { out, sessions: 12, files: 31, bytes: 48_200_000, projects: project ? [`cam/${project.split('/').pop()}`] : [], failed: [] };
  },
  cancel_session_import: (args) => {
    mockLog('cancel_session_import', args);
    const imports = archiveStatus.imports;
    if (!imports.some((entry) => entry.id === args.id && entry.finishedAt === null)) throw 'That import has finished already.';
    archiveStatus = { ...archiveStatus, imports: imports.filter((entry) => entry.id !== args.id) };
    return archiveStatus;
  },
};
