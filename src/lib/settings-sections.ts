import type { MessageKey } from "@/i18n";

/** The sections of Settings in order: what everyone needs first, the technical ones later, deleting last. */
export const SETTINGS_SECTIONS: { id: string; title: MessageKey }[] = [
  { id: "appearance", title: "settings.appearance" },
  { id: "lock", title: "lock.settingsTitle" },
  { id: "backups", title: "settings.backups" },
  { id: "data", title: "settings.yourData" },
  { id: "notifications", title: "settings.notifications" },
  { id: "ai", title: "ai.title" },
  { id: "mcp", title: "mcp.title" },
  { id: "updates", title: "update.title" },
  { id: "delete", title: "settings.deleteAll" },
];
