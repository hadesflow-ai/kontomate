/**
 * How a release is made: what the workflows may do, and the switches in the packaged program. The packaged app itself is
 * tried by scripts/start-packaged.mjs. Run: npm run test:server
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { check, done } from "./harness";

const dir = ".github/workflows";
const files = fs.readdirSync(dir).map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8") }));
const uses = files.flatMap(({ name, text }) => [...text.matchAll(/^\s*(?:- )?uses: (.*)$/gm)].map((m) => `${name}: ${m[1]}`));
check("every action is pinned to a commit and says which version that is", uses.length > 4 && uses.every((u) => /: [\w-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(u)), uses);
check("a checkout leaves no token behind", files.every(({ text }) => text.split("actions/checkout@").length === text.split("persist-credentials: false").length), null);
check("every workflow says what it may do", files.every(({ text }) => /^permissions:/m.test(text)) && !files.some(({ text }) => /write-all|pull_request_target/.test(text)), null);

const release = files.find((f) => f.name === "release.yml")!.text;
const [build, publish] = release.split(/^ {2}publish:$/m);
check("only the publish job may write", files.flatMap(({ text }) => text.match(/\w+: write/g) ?? []).join() === "contents: write" && /contents: write/.test(publish), null);
check("…which runs nothing from the repository or npm", !/checkout|setup-node|npm|npx|node /.test(publish.replace(/^\s*#.*$/gm, "")) && /needs: build/.test(publish), null);
const order = ["npm ci", "npm run test:server", "npm run package", "start-packaged.mjs", "upload-artifact@"].map((s) => build.indexOf(s));
check("what is uploaded was tested and started once", order.every((at, i) => at > (order[i - 1] ?? 0)) && !/--publish (always|onTag)/.test(release), order);
check("a failing command stops its step, also on Windows", /^ {4}defaults:\n {6}run:\n {8}shell: bash/m.test(build) && !/shell: (pwsh|powershell|cmd)/.test(build), null);
check("nothing in it comes from a cache", /package-manager-cache: false/.test(build) && !/^\s*cache:/m.test(build), null);

const { electronFuses: fuses } = createRequire(path.resolve("package.json"))("./electron-builder.config.cjs") as { electronFuses?: Record<string, boolean> };
check("the packaged app runs only its own code, and the MCP bridge can still start", fuses?.onlyLoadAppFromAsar === true && fuses.enableEmbeddedAsarIntegrityValidation === true
  && fuses.enableNodeOptionsEnvironmentVariable === false && fuses.enableNodeCliInspectArguments === false && fuses.grantFileProtocolExtraPrivileges === false
  && fuses.runAsNode === true && fuses.resetAdHocDarwinSignature === true, fuses);

done();
