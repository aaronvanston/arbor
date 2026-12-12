import type { AnalyticsAnswer, AnalyticsQuery, AnalyticsTable, ArchiveAnalyticsDetail, ArchiveExport, ArchiveExportRequest, ArchiveHealth, ArchiveStatus, FolderCheck, ImportPreview, LifetimeTokens } from './types';

/** The session archive: its store, collecting into it, old backups brought in, exporting sessions out of it, and the all-time token count it keeps. */
export type ArchiveCommands = {
  get_session_archive_health: { result: ArchiveHealth };
  get_session_archive_status: { result: ArchiveStatus };
  check_session_archive_folder: { args: { path: string }; result: FolderCheck };
  create_session_archive: { args: { path: string }; result: ArchiveStatus };
  use_session_archive: { args: { path: string }; result: ArchiveStatus };
  run_session_archive_now: { result: void };
  set_session_archive_paused: { args: { paused: boolean }; result: ArchiveStatus };
  save_session_archive_settings: { args: { gentle: boolean; otherMachines: boolean }; result: ArchiveStatus };
  set_session_archive_trim: { args: { days: number | null }; result: ArchiveStatus };
  set_session_archive_machine: { args: { machine: string; keep: boolean | null }; result: ArchiveStatus };
  set_session_archive_project: { args: { project: string; machine: string | null; keep: boolean | null }; result: ArchiveStatus };
  reveal_session_archive: { result: void };
  set_session_archive_analytics: { args: { enabled: boolean; detail: ArchiveAnalyticsDetail }; result: ArchiveStatus };
  clear_session_archive_analytics: { result: ArchiveStatus };
  read_session_analytics: { args: { sql: string; limit?: number | null; full?: boolean | null }; result: AnalyticsAnswer };
  read_session_analytics_tables: { result: AnalyticsTable[] };
  read_session_analytics_queries: { result: AnalyticsQuery[] };

  preview_session_import: { args: { path: string }; result: ImportPreview };
  add_session_import: { args: { path: string; machine: string }; result: ArchiveStatus };
  cancel_session_import: { args: { id: number }; result: ArchiveStatus };

  export_session_archive: { args: { request: ArchiveExportRequest }; result: ArchiveExport };

  get_lifetime_tokens: { args: { machine?: string | null }; result: LifetimeTokens };
};
