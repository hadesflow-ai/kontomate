// Settings: the order of its sections, the backup notes, what delete-all does to the backups, and the file dialogs.
import { QueryClient } from "@tanstack/react-query";
import { AppLockPanel, LockForm } from "@/components/AppLock";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { toastCount } from "@/hooks/use-toast";
import { t } from "@/i18n";
import { LOCK_KEY } from "@/lib/app-lock";
import { activate, check, done } from "@/lib/test/setup";
import { askInDialog, type BackupStatus } from "@/lib/backup";
import { config } from "@/lib/config";
import { getDraft, setDraft } from "@/lib/import-draft";
import type { Review } from "@/lib/import-review";
import { namesFrom } from "@/lib/own-names";
import Settings from "@/pages/Settings";
import { pageText } from "./pages";
import { elements, named, run, serve, words } from "./run";

await activate("en");
const missing = (text: string, ...parts: string[]) => parts.filter((p) => !text.includes(p));

const backup: BackupStatus = { data_dir: "C:\\Users\\me\\AppData\\Roaming\\KontoMate", backups: [{ name: "a.tar.gz", size: 1, created: "2026-12-25T10:00:00Z" }], can_reveal: true, can_restore: true, can_move: true, copies: 12, last_start: {} };
const page = (over: Partial<BackupStatus> = {}) => pageText(<Settings />, [["settings.get", { settings: { own_names: ["Ivan Ivanov", "Иван Иванов"] } }]], "/settings", (client: QueryClient) => {
  client.setQueryData(["app-lock"], { enabled: false, locked: false, idle_minutes: 0, wait_seconds: 0 });
  client.setQueryData(["backup-status"], { ...backup, ...over });
  client.setQueryData(["ai-status"], { configured: false, provider: "openrouter", base_url: "", model: "anthropic/claude-haiku-5.5", key_hint: null, secure_storage: true });
  client.setQueryData(["mcp-info"], { available: true, command: "KontoMate.exe", args: ["mcp.mjs"], env: {}, writes: false, tools: [{ name: "get_overview", title: "Overview", write: false }] });
  client.setQueryData(["update-status"], { state: "latest", version: "0.2.0", enabled: true, mode: "install" });
});

const text = page();
const TITLES = ["Appearance and language", "App lock", "Backups", "Your data", "Notifications", "AI", "Connect to AI apps", "Updates", "Delete everything"];
check("a list of the sections comes first, in the order of the page", text.includes(TITLES.join(" | ")), text.slice(0, 600));
const body = text.slice(text.indexOf(TITLES.join(" | ")) + TITLES.join(" | ").length);
const at = ["Appearance and language | “System”", "| App lock | A password", "| Backups | KontoMate backs up", "| Your data |", "| Notifications |", "| AI | Reading statements", "| Connect to AI apps | Let Claude", "| Updates | You have", "| Delete all financial data"].map((p) => body.indexOf(p));
check("everyday sections come before the technical ones, deleting is last", at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1])), at);
check("the setup for AI apps is folded away", !text.includes("claude_desktop_config.json") && text.includes("Set up"), text.slice(text.indexOf("| Connect to AI apps | Let"), text.indexOf("| Updates | You")));
check("the AI section lists what is sent, and what is never masked", missing(text, "What is sent", "To read a file", "To sort transactions", "For the assistant", "For the monthly report", "and what you type are not").length === 0, text);
check("the own name can be set, and the text says who gets it", missing(text, "Your name, as your banks write it", "it is sent to your AI provider", "Ivan Ivanov").length === 0, text);
check("delete-all says that older backups stay", missing(text, "A backup is made first", "The 12 backups you have stay in the backups folder.", "Delete my backups too").length === 0, body.slice(at[8]));

check("no note while the backups work", !text.includes("didn't work") && !text.includes("outside your own user folder"), text);
check("a full disk is said", missing(page({ backup_failed: "disk_full" }), "The last daily backup didn't work: the disk is full. Free up some space, then press “Back up now”.").length === 0, page({ backup_failed: "disk_full" }));
check("another failure too", missing(page({ backup_failed: "failed" }), "The last daily backup didn't work. Press “Back up now” to try again.").length === 0, null);
check("a data folder others may read is said", missing(page({ outside_profile: true }), "other accounts on this computer may be able to read it").length === 0, null);
const newer = page({ last_start: { failed: "restore_newer_version:0.9.0", file: "kontomate-2027.tar.gz" } });
check("a restore that failed says which file and why", missing(newer, "kontomate-2027.tar.gz", "0.9.0").length === 0 && !newer.includes("restore_newer_version"), newer);

// ---- Restore and Move: the server answers "waiting" while the file dialog is open
const answers = [{ waiting: true }, { waiting: true }, { restarting: true }];
const sent: unknown[] = [];
const r = await askInDialog({ action: "restore" }, async (b) => { sent.push(b); return answers.shift()!; });
check("it asks again until the dialog is answered", r.restarting === true && JSON.stringify(sent) === JSON.stringify([{ action: "restore" }, { action: "wait" }, { action: "wait" }]), { r, sent });
const refused = await askInDialog({ action: "move" }, async (b) => { if ((b as { action: string }).action === "wait") throw new Error("move_not_empty"); return { waiting: true }; }).catch((e: Error) => e.message);
check("an error after a long wait still arrives", refused === "move_not_empty", refused);

// ---- the lock screen
const locked = (folder?: string) => pageText(<AlertDialog open><LockForm folder={folder} /></AlertDialog>, []);
check("a forgotten password: the lock screen says which folder, with a button to copy it", missing(locked("C:\\Users\\me\\AppData\\Roaming\\KontoMate"), "delete lock.json in its data folder", "C:\\Users\\me\\AppData\\Roaming\\KontoMate", "Copy the folder's path").length === 0, locked("C:\\x"));
check("without the path there is no button", !locked().includes("Copy the folder's path") && locked().includes("KontoMate is locked"), locked());

check("names: one per line, without empty ones and doubles", JSON.stringify(namesFrom(" Ivan  Ivanov \n\nИван Иванов\nIvan Ivanov")) === JSON.stringify(["Ivan Ivanov", "Иван Иванов"]), namesFrom(" Ivan  Ivanov \n\nИван Иванов\nIvan Ivanov"));

// --- a change of the app lock that is refused
serve({ [config.routes.lock]: new Error("wrong_password") });
const client = new QueryClient();
client.setQueryData(LOCK_KEY, { enabled: true, locked: false, idle_minutes: 15, wait_seconds: 0 });
const lock = run({ type: AppLockPanel, props: {} }, client);
const answer = async (press: () => void) => {
  const before = toastCount();
  press();
  await new Promise((r) => setTimeout(r, 50));
  return { corner: toastCount() - before, form: lock.all().filter((e) => e.props.role === "alert").map(words) };
};
const idle = await answer(() => named(lock.all(), "IdleSelect").props.onChange(5));
check("other idle minutes that couldn't be saved: a message, as no form is open", idle.corner === 1 && !idle.form.length, idle);
lock.find((e) => words(e) === t("lock.change"))!.props.onClick();
const opened = lock.all().filter((e) => e.props.role === "alert");
const changed = await answer(() => lock.find((e) => e.type === "form")!.props.onSubmit({ preventDefault: () => {} }));
check("a form says it itself, and not before it was sent", !opened.length && !changed.corner && changed.form.length === 1, changed);

// --- deleting everything
serve({ [config.routes.dataDelete]: (p: { confirm: string }) => (p.confirm === "ИЗТРИЙ" ? { ok: true, copies_left: 0 } : new Error("invalid_input")) });
const sections = run({ type: Settings, props: {} }).find((e) => typeof e.props.children === "function")!.props.children({ settings: {} });
const panel = run(named(elements(sections), "DeletePanel"));
const review = { kind: "transactions", rows: [{ date: "2026-12-10", amount: -20, description: "LIDL" }] } as unknown as Review;
setDraft({ account: "1", review });
panel.find((e) => e.type === "form")!.props.onSubmit({ preventDefault: () => {} });
check("while it is not deleted yet, a statement under review stays", getDraft().review === review, getDraft());
await new Promise((r) => setTimeout(r, 50));
check("after deleting everything it is gone", getDraft().review === null && getDraft().account === "", getDraft());

done();
