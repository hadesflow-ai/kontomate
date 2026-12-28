// Minimal, safe Markdown → React (no HTML injection): headings, paragraphs, lists,
// pipe tables, **bold**, *italic*, `code`. Enough for assistant replies and reports.
import { Fragment, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { MASK, maskAmounts } from "@/lib/format";

// Stands for a hidden amount until the markup is read, which would take "****" for marks of bold text.
const HIDDEN = "\uE000";
const shown = (text: string) => text.split(HIDDEN).join(MASK);

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(shown(text.slice(last, m.index)));
    const t = m[0];
    const key = `${keyBase}-${i++}`;
    if (t.startsWith("**")) out.push(<strong key={key} className="font-semibold text-foreground">{shown(t.slice(2, -2))}</strong>);
    else if (t.startsWith("`")) out.push(<code key={key} className="rounded bg-muted px-1 py-0.5 text-[0.85em]">{shown(t.slice(1, -1))}</code>);
    else out.push(<em key={key}>{shown(t.slice(1, -1))}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(shown(text.slice(last)));
  return out;
}

const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const isDivider = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

export function Markdown({ text, className }: { text: string; className?: string }) {
  const lines = maskAmounts(text, HIDDEN).replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      const cls = level === 1 ? "text-lg font-bold" : level === 2 ? "text-base font-bold" : "text-sm font-semibold";
      blocks.push(<p key={k++} role="heading" aria-level={level + 1} className={cn(cls, "mt-3 first:mt-0")}>{inline(h[2], `h${k}`)}</p>);
      i++; continue;
    }

    if (isTableRow(line) && i + 1 < lines.length && isDivider(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(cells(lines[i++]));
      blocks.push(
        <div key={k++} className="my-2 overflow-x-auto modern-scrollbar">
          <table className="w-full text-sm">
            <thead><tr>{head.map((c, j) => <th key={j} scope="col" className="border-b border-border px-2 py-1.5 text-left font-semibold">{inline(c, `th${k}${j}`)}</th>)}</tr></thead>
            <tbody>{rows.map((r, ri) => <tr key={ri} className="border-b border-border/60">{r.map((c, j) => (
              <td key={j} className={cn("px-2 py-1.5", /^(\uE000|[−\-+]?[\d\s.,]+(%| ?€| ?лв\.?| ?\$)?)$/.test(c) && "text-right stat-number")}>{inline(c, `td${k}${ri}${j}`)}</td>
            ))}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ""));
        i++;
      }
      const ListTag = ordered ? "ol" : "ul";
      blocks.push(
        <ListTag key={k++} className={cn("my-1.5 space-y-1 pl-5", ordered ? "list-decimal" : "list-disc")}>
          {items.map((it, j) => <li key={j}>{inline(it, `li${k}${j}`)}</li>)}
        </ListTag>,
      );
      continue;
    }

    // Always consume the current line (e.g. a lone "| a |" that isn't a table) — never loop forever.
    const para: string[] = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s+/.test(lines[i]) && !/^\s*([-*•]|\d+[.)])\s+/.test(lines[i]) && !isTableRow(lines[i])) {
      para.push(lines[i++]);
    }
    blocks.push(
      <p key={k++} className="my-1.5 first:mt-0 last:mb-0">
        {para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p, `p${k}${j}`)}</Fragment>)}
      </p>,
    );
  }

  return <div className={cn("text-sm leading-relaxed", className)}>{blocks}</div>;
}

export default Markdown;
