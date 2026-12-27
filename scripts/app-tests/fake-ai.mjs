/** An AI on this computer: it speaks the OpenAI chat API (server/ai/client.ts) and says what a test wrote for it. */
import http from "node:http";

/** What the app asks for, by a word of the instructions it sends (server/ai/prompts.ts). */
const KINDS = { import: '"closing_balance"', categorize: '"category"' };

export async function fakeAi() {
  const ai = {
    url: "",
    /** The questions so far: { kind, text }. */
    asked: [],
    /** The answer to each kind of question, a value or a function of its text; an object is sent as JSON. */
    says: { import: { rows: [] }, categorize: { items: [] }, other: "OK" },
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { messages } = JSON.parse(body);
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    const kind = Object.keys(KINDS).find((k) => text.includes(KINDS[k])) ?? "other";
    ai.asked.push({ kind, text });
    const answer = typeof ai.says[kind] === "function" ? await ai.says[kind](text) : ai.says[kind];
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Connection", "close"); // or a question could meet the end of an idle connection
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: typeof answer === "string" ? answer : JSON.stringify(answer) } }] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  ai.url = `http://127.0.0.1:${server.address().port}/v1`;
  return ai;
}
