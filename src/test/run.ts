/**
 * Runs one component's own code (state, effects, queries) without drawing it, so that a test can press its buttons:
 * find an element among those it returned and call its props. A child is run the same way, from its element. Uses the
 * hook dispatcher inside React 18, as shallow renderers do.
 */
import * as React from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { UNSAFE_LocationContext as LocationContext, UNSAFE_NavigationContext as NavigationContext } from "react-router";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- props of any component
type Props = Record<string, any>;
export interface Element { type: unknown; props: Props }

type Internals = { ReactCurrentDispatcher: { current: unknown } };
const { ReactCurrentDispatcher: dispatcher } = (React as unknown as { __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: Internals }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

/** Answers the app's calls: with a value, or what a function makes of the parameters; an Error is a refusal. Returns the calls. */
export function serve(answers: Props): { method: string; params: Props }[] {
  const calls: { method: string; params: Props }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const method: string = body.method ?? url, params = body.params ?? body;
    calls.push({ method, params });
    const given = method in answers ? answers[method] : new Error(`the test has no answer for ${method}`);
    const answer = given instanceof Function ? given(params) : given;
    return answer instanceof Error ? new Response(JSON.stringify({ error: answer.message }), { status: 400 }) : new Response(JSON.stringify(answer));
  }) as typeof fetch;
  return calls;
}

const inRouter = () => new Map<unknown, unknown>([
  [LocationContext, { location: { pathname: "/", search: "", hash: "", state: null, key: "" }, navigationType: "POP" }],
  [NavigationContext, { basename: "/", static: false, navigator: { push: () => {}, replace: () => {}, go: () => {}, createHref: () => "" } }],
]);

/** Every element inside what a component returned, also those passed as props (a dialog's trigger, a page's buttons) and what a <QueryState> makes of its data. */
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  const { props } = node as Element;
  const loaded = typeof props.children === "function" && props.query?.data !== undefined ? elements(props.children(props.query.data)) : [];
  return [node as Element, ...Object.values(props).flatMap(elements), ...loaded];
}

export function run({ type, props }: Element, client = new QueryClient(), contexts = inRouter()) {
  const wrapped = type as { render?: unknown; type?: unknown }; // a forwardRef, a memo
  const draw = (typeof type === "function" ? type : wrapped.render ?? wrapped.type) as (p: Props) => unknown;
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
      try { shown = draw(props); } finally { dispatcher.current = before; }
      for (const work of effects) work();
    }
    return shown;
  };
  const all = () => elements(update());
  return {
    all, client,
    find: (match: (e: Element) => boolean) => all().find(match),
    /** After the server's data changed outside the component. */
    refresh: () => { changed = true; },
  };
}

/** The element of a component that its file doesn't export, by the component's name. */
export const named = (all: Element[], name: string) => all.find((e) => typeof e.type === "function" && new RegExp(`^${name}\\d*$`).test(e.type.name))!;

/** The words directly inside an element: "Add car". */
export const words = (e: Element | undefined): string => [e?.props.children].flat(9).filter((x) => typeof x === "string" || typeof x === "number").join("").trim();
