import type { SessionUpdate, ToolCall } from "@agentclientprotocol/sdk";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Steps } from "../src/agents/steps.ts";

const ROOT = "/work/demo";
const call = (fields: Partial<ToolCall>, id = "1"): SessionUpdate => ({ sessionUpdate: "tool_call", toolCallId: id, title: "", ...fields });
const more = (fields: Partial<ToolCall>, id = "1"): SessionUpdate => ({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields });
const said = (fields: Partial<ToolCall>) => new Steps(ROOT).read(call(fields));
const at = (...paths: string[]) => paths.map((path) => ({ path }));

describe("what an agent is doing", () => {
  it("is said in plain words", () => {
    assert.equal(said({ kind: "read", title: "Read file", locations: at(`${ROOT}/src/a.ts`) }), "📖 Reading `src/a.ts`");
    assert.equal(said({ kind: "read", title: "List files" }), "📖 Reading files");
    assert.equal(said({ kind: "edit", title: "Editing files", locations: at(`${ROOT}/a.ts`, `${ROOT}/b.ts`, `${ROOT}/c.ts`) }), "✏️ Editing `a.ts` and 2 more");
    assert.equal(said({ kind: "search", title: "grep x" }), "🔎 Searching files");
    assert.equal(said({ kind: "fetch", title: "Fetch https://a.b" }), "🌐 Looking on the web");
    assert.equal(said({ title: "sentry: list_issues", kind: "other" }), "sentry: list_issues");
    assert.equal(said({}), "Working");
  });

  it("shows commands, but not where the project is", () => {
    assert.equal(said({ kind: "execute", title: "bun test" }), "💻 Running `bun test`");
    assert.equal(said({ kind: "execute", title: "Terminal" }), "💻 Running a command");
    assert.equal(said({ kind: "execute", title: "x", rawInput: { command: `cd ${ROOT} && cat ${ROOT}/a.ts` } }), "💻 Running `cat a.ts`");
    assert.equal(said({ kind: "execute", title: "echo `date` 2>/dev/null" }), "💻 Running `echo 'date' 2>/dev/null`");
    assert.equal(said({ kind: "execute", title: "go test ./... && git log main..dev" }), "💻 Running `go test ./... && git log main..dev`");
  });

  it("never names files outside the project", () => {
    const inner = "../../../../.gemini/antigravity-cli/brain/2f816448/.system_generated/steps/7/output.txt";
    assert.equal(said({ title: `File ${inner}` }), "📄 Working on a file");
    assert.equal(said({ title: `File ${inner}`, kind: "read", locations: at(inner) }), "📖 Reading a file");
    assert.equal(said({ kind: "read", locations: at("/work/demo-2/a.ts") }), "📖 Reading a file");
    assert.equal(said({ kind: "execute", title: `cat ${ROOT}-2/a.ts ~/x "/Users/me/My Files/b" a/../../c $HOME/d /e\\ f` }), "💻 Running `cat … … … … … …`");
  });

  it("follows details that come later, and repeats nothing", () => {
    const steps = new Steps(ROOT);
    assert.equal(steps.read(call({ kind: "edit", title: "Edit" })), "✏️ Editing files");
    assert.equal(steps.read(more({ locations: at(`${ROOT}/a.ts`) })), "✏️ Editing `a.ts`");
    assert.equal(steps.read(more({ rawInput: { b: 1 } })), undefined);
    assert.equal(steps.read(more({ status: "completed", title: "Done" })), undefined);
    assert.equal(steps.read(more({ title: "Late" })), undefined);
    assert.equal(steps.read(call({ kind: "edit", title: "Edit", locations: at(`${ROOT}/a.ts`) }, "2")), undefined);
  });
});
