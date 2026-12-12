import { loadAccountFiles } from '../services/accountsStore';
import type { ExclusionChange } from '../services/extraModelAccess';
import { publish } from './host';

/** Undo belongs to the window, not the background policy that applied the change. */
export function announceAccessChanges(changes: ExclusionChange[]) {
  if (!changes.length) return;
  void loadAccountFiles();
  publish({ access: changes });
}
