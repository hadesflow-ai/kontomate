/** Renders a page as text with its answers already loaded, without a browser or a server. */
import { createElement, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { LanguageProvider } from "@/i18n/provider";
import { PrivacyProvider } from "@/lib/privacy";
import { ThemeProvider } from "@/lib/theme";

// The theme asks the window for the system's colours; nothing else needs one to render.
(globalThis as Record<string, unknown>).window ??= { matchMedia: () => ({ matches: false }) };

/** An answer of `api.finance`: the method, what it returns, and the parameters the page asks with. */
export type Answer = [method: string, data: unknown, params?: Record<string, unknown>];

export function pageHtml(page: ReactElement, answers: Answer[], at = "/", seed?: (client: QueryClient) => void): string {
  const client = new QueryClient();
  for (const [method, data, params = {}] of answers) client.setQueryData(["finance", 1, method, params], data); // as in useFinance
  seed?.(client);
  return renderToStaticMarkup(createElement(ThemeProvider, null, createElement(LanguageProvider, null, createElement(PrivacyProvider, null,
    createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [at] }, page))))));
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'" };

/** The text of the page; the texts of its elements are separated by " | ". */
export const textOf = (html: string) => html
  .replace(/<(script|style)[^>]*>.*?<\/\1>/gs, "").replace(/<[^>]+>/g, "\n")
  .replace(/&(amp|lt|gt|quot|#x27);/g, (e) => ENTITIES[e]).replace(/\u00a0|\u202f/g, " ")
  .split(/\n+/).map((s) => s.trim()).filter(Boolean).join(" | ");

export const pageText = (...args: Parameters<typeof pageHtml>) => textOf(pageHtml(...args));

/** The texts of the yellow buttons (the main action; a view has at most one). */
export const yellow = (html: string) => [...html.matchAll(/<(?:button|a)\b[^>]*class="([^"]*)"[^>]*>(.*?)<\/(?:button|a)>/gs)].filter((m) => /(^|\s)bg-primary(\s|$)/.test(m[1])).map((m) => m[2].replace(/<[^>]+>/g, "").trim());
