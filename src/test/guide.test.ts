// The welcome guide's "Add your first account": by hand comes first, whatever was ticked, and every choice leads somewhere.
import { check, done } from "../../server/test/harness";
import { sourcesFor } from "../components/onboarding/sources";
import { navPageAt } from "../lib/nav";
import { TRACKS, type Track } from "../lib/onboarding";
import en from "../i18n/locales/en";

const keys = (tracks: Track[]) => sourcesFor(tracks, false).map((s) => s.key);
const picks: Track[][] = [[], ...TRACKS.map((x) => [x]), [...TRACKS]];

check("by hand is always the first choice, once", picks.every((p) => keys(p)[0] === "account" && keys(p).filter((k) => k === "account").length === 1), picks.map(keys));
check("it opens the dialog on Accounts", sourcesFor([], false)[0].to === "/accounts?add=1", sourcesFor([], false)[0].to);
check("nothing ticked: every choice", keys([]).length === 8, keys([]));
check("only what was ticked follows", keys(["car"]).join() === "account,car" && keys(["bank"]).join() === "account,bank,connect-bank", [keys(["car"]), keys(["bank"])]);
check("every choice leads to a page", sourcesFor([], false).every((s) => navPageAt(s.to.split("?")[0])), sourcesFor([], false).map((s) => s.to));
// The portfolio has no kind for cash: money at home is an account.
const toPortfolio = sourcesFor([], false).filter((s) => s.to === "/portfolio").map((s) => en[s.title] + en[s.text]);
check("cash isn't sent to the portfolio", toPortfolio.length === 1 && !/cash/i.test(toPortfolio.join()), toPortfolio);
check("without an AI key the statement choice says so", sourcesFor(["bank"], true).find((s) => s.key === "bank")?.text === "onboarding.source.importTextNoAi", null);

done();
