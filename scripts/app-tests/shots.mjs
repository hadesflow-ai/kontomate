// npm run test:app -- --shots: a picture of every page with the demo data, to look through after a change of the design.
import path from "node:path";
import { everyPage, results } from "./harness.mjs";

const pictures = (app, width, theme) => everyPage(app, (name) => app.page.screenshot({
  path: path.join(results, "shots", `${name.toLowerCase().replace(/[^a-z]+/g, "-")}-${width}-${theme}.png`), fullPage: true, animations: "disabled",
}));

export default [375, 768, 1280].flatMap((width) => ["light", "dark"].map((theme) => (
  [`every page at ${width} px, ${theme}`, { data: "demo", ai: true, width, theme }, (app) => pictures(app, width, theme)]
)));
