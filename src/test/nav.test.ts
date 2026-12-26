// The menu: one entry per group, every page's old address still works, and what the welcome guide hid stays hidden.
import fs from "node:fs";
import { check, done } from "../../server/test/harness";
import { NAV_FOOTER, NAV_SECTIONS, isAt, navItemAt, navPageAt, visibleSections, visibleTabs } from "../lib/nav";
import { navItemVisible } from "../lib/nav-visibility";
import type { Track } from "../lib/onboarding";
import en from "../i18n/locales/en";

const filter = (tracks?: Track[], showAll = false) => (page: { track?: Track | Track[] }) => navItemVisible(page, tracks, showAll);
const names = (tracks?: Track[], showAll?: boolean) => visibleSections(filter(tracks, showAll)).flatMap((s) => s.items.map((i) => en[i.title]));

// ---- Every page of the app belongs to one entry
const routes = [...fs.readFileSync("src/App.tsx", "utf8").matchAll(/<Route path="(\/[a-z]*)"/g)].map((m) => m[1]);
check("the routes are found in App.tsx", routes.length === 20 && routes.includes("/markets"), routes);
const items = [...NAV_SECTIONS.flatMap((s) => s.items), ...NAV_FOOTER];
const owners = (route: string) => items.filter((i) => isAt(i.route, route) || i.tabs?.some((x) => isAt(x.route, route)));
check("every page belongs to exactly one entry", routes.every((r) => owners(r).length === 1), routes.filter((r) => owners(r).length !== 1));
check("every page has its own name for the window title",
  new Set(routes.map((r) => navPageAt(r)?.title)).size === routes.length, routes.map((r) => [r, navPageAt(r)?.title]));
check("a page of a group finds its entry", navItemAt("/plan")?.route === "/budget" && navItemAt("/markets")?.route === "/portfolio" && navItemAt("/connections")?.route === "/import"
  && navItemAt("/releases")?.route === "/support", ["/plan", "/markets", "/connections", "/releases"].map((r) => navItemAt(r)?.route));
check("an address below a page belongs to it, an unknown one to nothing", navItemAt("/accounts/12")?.route === "/accounts" && navItemAt("/accountsx") === undefined && navItemAt("/nope") === undefined, null);
check("a tab that only opens a dialog elsewhere isn't a page", navItemAt("/accounts")?.route === "/accounts" && navPageAt("/accounts")?.title === "nav.accounts", navPageAt("/accounts"));

// ---- The frame around every page (AppShell): one <main>, and a way past the menu
const parts = fs.readdirSync("src", { recursive: true }).map((f) => `src/${String(f).replace(/\\/g, "/")}`).filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"));
const own = parts.filter((f) => /<main\b/.test(fs.readFileSync(f, "utf8")));
check("only the frame has a <main> (the lock screen may, it stands in for it): a page uses <div>", own.filter((f) => f !== "src/components/AppLock.tsx").join() === "src/components/AppShell.tsx", own);
const shell = fs.readFileSync("src/components/AppShell.tsx", "utf8");
check("the link past the menu comes before the menu", shell.indexOf("common.skipToContent") > 0 && shell.indexOf("common.skipToContent") < shell.indexOf("<aside"), null);

// ---- Its length
check("at most 12 entries, and 2 below", names().length === 12 && NAV_FOOTER.length === 2, names());

// ---- What the welcome guide hid
check("nothing hidden when the guide was skipped", names([]).length === 12 && names(undefined).length === 12, names([]));
const bank = names(["bank"]);
check("only what isn't tracked is hidden", !bank.some((n) => ["Portfolio", "Property", "Car"].includes(n)) && bank.length === 9, bank);
check("a section without entries is gone", visibleSections(filter(["bank"])).every((s) => s.items.length > 0 && s.title !== "nav.investments" && s.title !== "nav.homeCar"), visibleSections(filter(["bank"])).map((s) => s.title));
check("“Show all sections” brings everything back", names(["bank"], true).length === 12, names(["bank"], true));
const portfolio = navItemAt("/portfolio")!;
const tabs = (tracks: Track[], at: string) => visibleTabs(portfolio, filter(tracks), at).map((x) => x.route).join();
check("gold only: the portfolio without the other tabs", names(["gold_cash"]).includes("Portfolio") && tabs(["gold_cash"], "/portfolio") === "/portfolio", tabs(["gold_cash"], "/portfolio"));
check("a hidden tab shows while its page is open", tabs(["gold_cash"], "/markets") === "/portfolio,/markets", tabs(["gold_cash"], "/markets"));
check("investments: all three tabs", tabs(["investments"], "/portfolio") === "/portfolio,/recurring,/markets", tabs(["investments"], "/portfolio"));

done();
