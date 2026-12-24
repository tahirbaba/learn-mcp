/**
 * npm run evals                 both parts below, then evals/results.md
 * npm run evals -- choice       part 1 only (cheaper)
 *
 * Step 17: does the MODEL pick the right tool for what a sales manager types? The tests
 * prove each tool works; this measures whether the tool names and descriptions lead the
 * model to the right one (book lesson: tool descriptions are prompts).
 *
 *   Part 1, choice only: reads the tool definitions from the staging server's tools/list,
 *     sends each of the 30 prompts in evals/tool-choice.json to the Claude API with those
 *     definitions, and checks which tool (and key arguments) the model chooses. Nothing
 *     runs on the server: the tool call is only read, never executed.
 *   Part 2, connector run: the READ-ONLY prompts only, with the staging server attached
 *     through the Claude API's MCP connector, which really runs the tools it calls. Write
 *     tools are switched off in the connector, so nothing changes. The connector returns
 *     no widgets, so widgets are checked in the manual pass in claude.ai and ChatGPT.
 *
 * Needs, in .dev.vars (never committed):
 *   ANTHROPIC_API_KEY   a Claude API key (each full run costs a few cents)
 *   EVAL_MCP_URL        the staging server, e.g. https://learn-mcp-step-20-staging.<you>.workers.dev/mcp
 *   EVAL_MCP_TOKEN      an access token for a test user, copied from the MCP Inspector after
 *                       signing in (it expires; get a fresh one before each run)
 * Step 19: EVAL_SET=dashboard-intents npm run evals -- choice runs the dashboard set.
 * Writes evals/results.md (a table per prompt) and exits 1 if part 1 scores below
 * evals/tool-choice-baseline.json.
 */
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Prompt = {
  id: string;
  prompt: string;
  tool: string;
  args: Record<string, unknown>;
  widget: string | null;
  readOnly: boolean;
  alsoOkNoTool?: boolean;
};
type McpTool = { name: string; description?: string; inputSchema: Anthropic.Tool.InputSchema; annotations?: { readOnlyHint?: boolean } };
type Row = { id: string; prompt: string; expected: string; chose: string; pass: boolean; why: string };

const MODEL = "claude-opus-5-5";
const SYSTEM =
  "You are Stockroom's sales assistant for a distributor's staff. Use the tools to answer. Call at most one tool for the request.";
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);
// Step 19: EVAL_SET=dashboard-intents runs evals/dashboard-intents.json (the 20 dashboard
// intents) instead of the step 17 set, against the same baseline.
const set = process.env.EVAL_SET ?? "tool-choice";
const { prompts } = JSON.parse(readFileSync(here(`../evals/${set}.json`), "utf8")) as { prompts: Prompt[] };
const baseline = JSON.parse(readFileSync(here("../evals/tool-choice-baseline.json"), "utf8")) as { choicePassRate: number };

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .dev.vars (see the top of scripts/evals.ts).`);
  return value;
}

/** tools/list over Streamable HTTP. The reply is JSON or one SSE event, depending on the server. */
async function listTools(url: string, token: string): Promise<McpTool[]> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!response.ok) throw new Error(`tools/list failed with HTTP ${response.status}. Is EVAL_MCP_TOKEN fresh?`);
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}";
  const body = JSON.parse(json) as { result?: { tools: McpTool[] }; error?: { message: string } };
  if (!body.result) throw new Error(`tools/list returned an error: ${body.error?.message ?? "no result"}`);
  return body.result.tools;
}

/** Every expected argument must be present with the same value (strings compared without case). */
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown>): string | null {
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key];
    const same = typeof want === "string" && typeof got === "string" ? want.toLowerCase() === got.toLowerCase() : want === got;
    if (!same) return `${key}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
  }
  return null;
}

async function choiceOnly(client: Anthropic, tools: McpTool[]): Promise<Row[]> {
  const definitions: Anthropic.Tool[] = tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  const rows: Row[] = [];
  for (const p of prompts) {
    // tool_choice "auto": the model may also answer without a tool, which is itself a result.
    const message = await client.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low" },
      system: SYSTEM,
      tools: definitions,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    });
    const use = message.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    const chose = use?.name ?? "(no tool)";
    let pass = use ? use.name === p.tool : Boolean(p.alsoOkNoTool);
    let why = use ? (use.name === p.tool ? "" : "wrong tool") : p.alsoOkNoTool ? "answered without a tool (allowed)" : "no tool called";
    if (use && pass) {
      const mismatch = argsMatch(p.args, use.input as Record<string, unknown>);
      if (mismatch) [pass, why] = [false, mismatch];
    }
    rows.push({ id: p.id, prompt: p.prompt, expected: p.tool, chose, pass, why });
    console.log(`${pass ? "PASS" : "FAIL"} ${p.id} ${p.tool} <- ${chose} ${why}`);
  }
  return rows;
}

async function connectorRun(client: Anthropic, tools: McpTool[], url: string, token: string): Promise<Row[]> {
  // Only read-only tools are switched on in the connector, so a wrong choice can't write.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const configs = Object.fromEntries(readOnly.map((name) => [name, { enabled: true }]));
  const rows: Row[] = [];
  for (const p of prompts.filter((x) => x.readOnly)) {
    const message = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      output_config: { effort: "low" },
      betas: ["mcp-client-2025-11-20"],
      system: SYSTEM,
      mcp_servers: [{ type: "url", url, name: "stockroom", authorization_token: token }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
      messages: [{ role: "user", content: p.prompt }],
    });
    const uses = message.content.filter((b) => b.type === "mcp_tool_use") as Anthropic.Beta.BetaMCPToolUseBlock[];
    const results = message.content.filter((b) => b.type === "mcp_tool_result") as Anthropic.Beta.BetaMCPToolResultBlock[];
    const chose = uses.map((u) => u.name).join(", ") || "(no tool)";
    const ran = uses.some((u) => u.name === p.tool);
    const failed = results.some((r) => r.is_error);
    const pass = (ran || (uses.length === 0 && Boolean(p.alsoOkNoTool))) && !failed;
    const why = failed ? "the tool returned an error" : ran ? "" : "expected tool not called";
    rows.push({ id: p.id, prompt: p.prompt, expected: p.tool, chose, pass, why });
    console.log(`${pass ? "PASS" : "FAIL"} ${p.id} ${p.tool} <- ${chose} ${why}`);
  }
  return rows;
}

function table(title: string, rows: Row[]): string {
  const passed = rows.filter((r) => r.pass).length;
  const lines = rows.map((r) => `| ${r.id} | ${r.prompt.replaceAll("|", "/")} | ${r.expected} | ${r.chose} | ${r.pass ? "pass" : "FAIL"} | ${r.why} |`);
  return [`## ${title}: ${passed} of ${rows.length}`, "", "| ID | Prompt | Expected | Chose | Result | Why |", "| --- | --- | --- | --- | --- | --- |", ...lines, ""].join("\n");
}

const url = need("EVAL_MCP_URL");
const token = need("EVAL_MCP_TOKEN");
need("ANTHROPIC_API_KEY");
const client = new Anthropic();
const tools = await listTools(url, token);
console.log(`${tools.length} tools on ${new URL(url).host}`);

const choice = await choiceOnly(client, tools);
const connector = process.argv[2] === "choice" ? [] : await connectorRun(client, tools, url, token);

const rate = choice.filter((r) => r.pass).length / choice.length;
const report = [
  `# Tool-choice eval results`,
  "",
  `Run ${new Date().toISOString()} with ${MODEL} against ${new URL(url).host}. Widgets are checked in the manual pass (NOTES.md).`,
  "",
  table("Part 1, choice only", choice),
  connector.length ? table("Part 2, connector run (read-only tools)", connector) : "",
].join("\n");
const resultsFile = set === "tool-choice" ? "results.md" : `${set}-results.md`;
writeFileSync(here(`../evals/${resultsFile}`), report);
console.log(`Choice pass rate ${(rate * 100).toFixed(0)}% (baseline ${(baseline.choicePassRate * 100).toFixed(0)}%). Wrote evals/${resultsFile}.`);
if (rate < baseline.choicePassRate) process.exit(1);
