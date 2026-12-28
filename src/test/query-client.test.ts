// The query client: works without internet, keeps the data when a refresh fails, reports a failed save once.
import { MutationObserver, QueryObserver, onlineManager } from "@tanstack/react-query";
import { check, done } from "../../server/test/harness";
import { createQueryClient, shownInForm, staleSince } from "../lib/query-client";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const inTime = <T,>(p: Promise<T>) => Promise.race([p, tick(300).then(() => "still waiting" as const)]);

const shown: string[] = [];
const client = createQueryClient({ show: (e) => { shown.push(`shared: ${e.message}`); }, latest: () => shown.length });

// ---- Without internet (the server is on this computer)
onlineManager.setOnline(false);
const loaded = await inTime(client.fetchQuery({ queryKey: ["offline"], queryFn: async () => "data" }));
check("a page loads without internet", loaded === "data", loaded);
const saving = new MutationObserver(client, { mutationFn: async (n: number) => n + 1 });
const saved = await inTime(saving.mutate(1));
check("a save goes out without internet", saved === 2, saved);
onlineManager.setOnline(true);

// ---- A refresh that fails
let answer: () => Promise<string> = async () => "first";
const observer = new QueryObserver<string, Error>(client, { queryKey: ["page"], queryFn: () => answer(), retry: false });
const stop = observer.subscribe(() => {});
await tick();
const since = client.getQueryState(["page"])!.dataUpdatedAt;
check("nothing is out of date after a good load", staleSince(client) === 0, staleSince(client));
answer = async () => { throw new Error("no answer"); };
await tick();
await observer.refetch();
const kept = observer.getCurrentResult();
check("a failed refresh keeps the data and shows no error page", kept.data === "first" && kept.error === null && !kept.isError, { data: kept.data, error: String(kept.error), status: kept.status });
check("and the app knows since when the data is", staleSince(client) === since, { staleSince: staleSince(client), since });
answer = async () => "second";
await observer.refetch();
check("a good refresh clears that", observer.getCurrentResult().data === "second" && staleSince(client) === 0, staleSince(client));
answer = async () => { throw new Error("no answer"); };
await observer.refetch();
stop();
check("data no page shows doesn't count", staleSince(client) === 0, staleSince(client));

const first = new QueryObserver<string, Error>(client, { queryKey: ["never loaded"], queryFn: async () => { throw new Error("no answer"); }, retry: false });
const stopFirst = first.subscribe(() => {});
await tick();
check("a first load that fails is an error", first.getCurrentResult().error?.message === "no answer", first.getCurrentResult().status);
stopFirst();

// ---- A save that fails
const failing = () => new MutationObserver<unknown, Error, number>(client, { mutationFn: async () => { throw new Error("refused"); } });
const plain = failing();
const stopPlain = plain.subscribe(() => {});
plain.mutate(1).catch(() => {});
await tick();
check("a failed save without its own message is reported", shown.join() === "shared: refused", shown);

shown.length = 0;
const own = failing();
const stopOwn = own.subscribe(() => {});
own.mutate(1, { onError: (e) => { shown.push(`page: ${e.message}`); } }).catch(() => {});
await tick();
check("a page's own message is the only one", shown.join() === "page: refused", shown);

shown.length = 0;
await failing().mutate(1).catch((e: Error) => { shown.push(`caught: ${e.message}`); });
await tick();
check("also when the page catches the error itself", shown.join() === "caught: refused", shown);

shown.length = 0;
const form = failing();
const close = form.subscribe(() => {});
form.mutate(1, { onError: shownInForm }).catch(() => {});
await tick();
check("what an open form shows itself isn't said again", shown.length === 0 && form.getCurrentResult().error?.message === "refused", shown);
form.mutate(1, { onError: shownInForm }).catch(() => {});
close();
await tick();
check("a save that fails after its form was closed is", shown.join() === "shared: refused", shown);
stopPlain();
stopOwn();

done();
