import { apiPost } from "@/lib/api";
import { config } from "@/lib/config";

/** POST /api/backup { action: "status" } (server/routes.ts). */
export interface BackupStatus {
  data_dir: string;
  backups: { name: string; size: number; created: string }[];
  can_reveal: boolean;
  can_restore?: boolean;
  can_move?: boolean;
  /** All copies in the backups folder, also those kept before a restore, an update or a deletion. */
  copies?: number;
  /** Only while the last daily backup didn't work. */
  backup_failed?: "disk_full" | "failed";
  /** Windows: the data folder is outside the user's own folder, so other accounts may be able to read it. */
  outside_profile?: boolean;
  /** What happened at this start: a restored backup, or a restore or move that failed; `file` is the backup's name. */
  last_start?: { restored?: string; failed?: string; file?: string };
}

/** What Restore and Move answer: nothing chosen, the app restarts, or a question about a cloud-synced folder. */
export interface DialogAnswer { waiting?: boolean; cancelled?: boolean; restarting?: boolean; cloud?: string; target?: string }

export const backupCall = <T = unknown>(body: Record<string, unknown>) => apiPost<T>(config.routes.backup, body);

/** Restore and Move open a file dialog. While it is open the server answers `waiting`; then ask on, for as long as it takes. */
export async function askInDialog(body: Record<string, unknown>, call: (body: Record<string, unknown>) => Promise<DialogAnswer> = backupCall): Promise<DialogAnswer> {
  let answer = await call(body);
  while (answer.waiting) answer = await call({ action: "wait" });
  return answer;
}
