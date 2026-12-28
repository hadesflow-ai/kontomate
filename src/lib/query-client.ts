/**
 * The app's React Query client.
 *
 * - The server runs on this computer, so requests always go out ("always"), also while the internet is down: by default
 *   React Query holds them back until the browser says it is online again.
 * - A refresh that fails keeps the data on screen, on every page: the query goes back to "success" with the data it had,
 *   so a page's error state is only for a first load. <StaleNotice> says since when the data is.
 * - A save that fails is always reported, once: by the page when it has a message of its own (a toast, or a text in the
 *   form, which says so with `onError: shownInForm`), otherwise here.
 */
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";

interface Messages {
  /** Says that a save failed. */
  show: (error: Error) => void;
  /** Identifies the latest message on screen; it changes when a page shows one. */
  latest: () => unknown;
}

let inForms = 0;
/** The `onError` of a save whose form shows the error itself. It isn't called once the form is closed; then the message comes from here. */
export const shownInForm = () => { inForms++; };

export function createQueryClient(messages: Messages): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (_error, query) => {
        if (query.state.data !== undefined) query.setState({ status: "success", error: null });
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => {
        // This runs before the page's own onError or catch. Look after them: a new message means the page said it.
        const before = messages.latest(), formsBefore = inForms;
        setTimeout(() => { if (messages.latest() === before && inForms === formsBefore) messages.show(error); }, 0);
      },
    }),
    defaultOptions: {
      queries: { networkMode: "always", refetchOnWindowFocus: true },
      mutations: { networkMode: "always" },
    },
  });
}

type CachedQuery = ReturnType<ReturnType<QueryClient["getQueryCache"]>["getAll"]>[number];

/** On screen, with data, and the last refresh failed. */
export const isStaleOnScreen = (q: CachedQuery) =>
  q.isActive() && q.state.data !== undefined && q.state.errorUpdatedAt > q.state.dataUpdatedAt;

/** When the oldest data on screen that couldn't be refreshed was loaded (ms); 0 when everything is up to date. */
export function staleSince(client: QueryClient): number {
  const times = client.getQueryCache().getAll().filter(isStaleOnScreen).map((q) => q.state.dataUpdatedAt);
  return times.length ? Math.min(...times) : 0;
}
