/**
 * Runs one component's own code (state, effects, queries) without drawing it, so that a test can press its buttons:
 * find an element among those it returned and call its props. A child is run the same way, from its element. Uses the
 * hook dispatcher inside React 18, as shallow renderers do.
 */
import * as React from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- props of any component
type Props = Record<string, any>;
export interface Element { type: unknown; props: Props }

type Internals = { ReactCurrentDispatcher: { current: unknown } };
const { ReactCurrentDispatcher: dispatcher } = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: Internals }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

export function run({ type, props }: Element, client = new QueryClient(), contexts = new Map<unknown, unknown>()) {
  const cells: unknown[] = [];
  let at = 0, changed = true, effects: (() => void)[] = [], shown: unknown = null;
  const cell = <T,>(make: () => T) => { const i = at++; if (!(i in cells)) cells[i] = make(); return [cells[i] as T, i] as const; };
  const state = <T,>(first: T | (() => T)) => {
    const [value, i] = cell(() => (first instanceof Function ? first() : first));
    return [value, (next: unknown) => { const v = next instanceof Function ? next(cells[i]) : next; if (!Object.is(v, cells[i])) { cells[i] = v; changed = true; } }];
  };
  const effect = (work: () => void, deps?: unknown[]) => {
    const [last, i] = cell<{ deps?: unknown[] }>(() => ({}));
    if (!deps || !last.deps || deps.some((d, n) => !Object.is(d, last.deps![n]))) { cells[i] = { deps }; effects.push(work); }
  };
  const hooks = {
    useState: state, useEffect: effect, useLayoutEffect: effect, useInsertionEffect: effect,
    useRef: (current: unknown) => cell(() => ({ current }))[0],
    useMemo: (make: () => unknown) => make(), useCallback: (f: unknown) => f, useDebugValue: () => {}, useId: () => `id${at}`,
    useContext: (c: { _currentValue: unknown }) => ((c as unknown) === QueryClientContext ? client : contexts.has(c) ? contexts.get(c) : c._currentValue),
    useSyncExternalStore: (subscribe: (f: () => void) => unknown, get: () => unknown) => { cell(() => subscribe(() => { changed = true; })); return get(); },
  };
  /** Runs it again while its state changes, as React would. */
  const update = () => {
    for (let n = 0; changed; n++) {
      if (n > 50) throw new Error("it never stops changing");
      changed = false; at = 0; effects = [];
      const before = dispatcher.current;
      dispatcher.current = hooks;
      try { shown = (type as (p: Props) => unknown)(props); } finally { dispatcher.current = before; }
      for (const work of effects) work();
    }
    return shown;
  };
  /** Every element it returned, also those passed as props (a dialog's trigger, a page's buttons). */
  const all = (): Element[] => {
    const found: Element[] = [];
    const walk = (x: unknown) => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (React.isValidElement(x)) { found.push(x as Element); Object.values(x.props as Props).forEach(walk); }
    };
    walk(update());
    return found;
  };
  return {
    all, client,
    find: (match: (e: Element) => boolean) => all().find(match),
    /** After the server's data changed outside the component. */
    refresh: () => { changed = true; },
  };
}

/** The words directly inside an element: "Add car". */
export const words = (e: Element | undefined): string => [e?.props.children].flat(9).filter((x) => typeof x === "string" || typeof x === "number").join("").trim();
