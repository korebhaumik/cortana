import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AGENTS } from "../src/agents/commands.ts";
import { startAgentProcess } from "../src/agents/process.ts";
import { Build, runsCompiled } from "../src/compiled.ts";
import { Home } from "../src/config.ts";
import { checkBackground } from "../src/doctor.ts";
import { ToolLink } from "../src/hub/tool-link.ts";
import { TOOLS } from "../src/hub/tools.ts";
import { withBun } from "../src/runtime.ts";
import { nextPort, until } from "./helpers.ts";

const ADAPTER = "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js";

function folder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cortana-aot-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** A project whose own Bun settings would change any program that loads them. */
function project(t: TestContext): string {
  const dir = folder(t);
  write(dir, { ".env": "FROM_PROJECT=yes\nCORTANA_HOME=/nowhere\n", "bunfig.toml": 'preload = ["./preload.ts"]\n', "preload.ts": 'console.log("preloaded");\n' });
  return dir;
}

/** A small stand-in for Cortana's code, and a Bun that can be replaced. */
function small(t: TestContext) {
  const dir = folder(t);
  const root = join(dir, "code");
  write(root, {
    "package.json": "{}",
    "bun.lock": "",
    "tsconfig.json": "{}",
    "src/main.ts": `import { word } from "./word.ts";
console.log(word, process.env.FROM_PROJECT ?? "nothing", process.argv.slice(2).join());
if (process.argv[2] === "wait") setTimeout(async () => console.log((await import("./late.ts")).late), 2500);\n`,
    "src/word.ts": 'export const word = "one";\n',
    "src/late.ts": 'export const late = "late one";\n',
    "src/hub/tool-server.ts": 'console.log("tools");\n',
    [ADAPTER]: 'console.log("adapter");\n',
  });
  const bun = join(dir, "bun");
  writeFileSync(bun, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  chmodSync(bun, 0o755);
  return { root, bun, dir: join(dir, "build"), build: new Build({ dir: join(dir, "build"), root, bun }) };
}

const output = ({ command, args }: { command: string; args: string[] }, cwd: string) => execFileSync(command, args, { cwd, encoding: "utf8" });

describe("compiled programs", () => {
  it("run without the settings of the folder they start in", async (t) => {
    const { build, root } = small(t);
    assert.equal(build.command("main"), undefined);
    assert.deepEqual(build.start("main", "hub"), withBun(join(root, "src/main.ts"), "hub"));
    await build.make();
    assert.deepEqual(build.start("main", "hub"), build.command("main", "hub"));
    assert.equal(output(build.command("main", "hub")!, project(t)), "one nothing hub\n");
    assert.equal(output(build.command("tool-server")!, project(t)), "tools\n");

    const agents = build.agents();
    assert.deepEqual([agents.claude.id, output(agents.claude, project(t))], ["claude", "adapter\n"]);
    assert.equal(agents.claude.args[0], "--aot-program-file");
    assert.deepEqual(agents.codex, AGENTS.codex);
    write(root, { [ADAPTER]: 'console.log("updated");\n' });
    assert.deepEqual(agents.claude, { id: "claude", ...withBun(join(root, ADAPTER)) }); // The same object, asked again.
  });

  it("are never used after the code, a package, Bun or the program itself changed", async (t) => {
    const { build, root, bun, dir } = small(t);
    const changes: Record<string, () => void> = {
      code: () => write(root, { "src/word.ts": 'export const word = "two";\n' }),
      packages: () => appendFileSync(join(root, "bun.lock"), "\n"),
      "a missing file": () => rmSync(join(root, "src/late.ts")),
      bun: () => appendFileSync(bun, "# newer\n"),
      "a program that was cut short": () => truncateSync(join(dir, "main.aot"), 1000),
      "a program that is gone": () => rmSync(join(dir, "main.aot")),
    };
    for (const [what, change] of Object.entries(changes)) {
      write(root, { "src/late.ts": 'export const late = "late one";\n' });
      await build.make();
      assert.ok(build.command("main"), what);
      change();
      assert.equal(build.command("main"), undefined, what);
      assert.ok(build.exists, what);
    }
    assert.equal(output(build.start("main"), root), "two nothing \n");
    // The same files elsewhere are another Cortana.
    await build.make();
    assert.equal(new Build({ dir, bun }).command("main"), undefined);
  });

  it("can be replaced while one runs", async (t) => {
    const { build, root, dir } = small(t);
    await build.make();
    const { command, args } = build.command("main", "wait")!;
    const old = spawn(command, args);
    let said = "";
    old.stdout.on("data", (chunk) => (said += chunk));
    const ended = new Promise((resolve) => old.once("close", resolve));
    await until(() => said.includes("one"), "the old program");
    write(root, { "src/word.ts": 'export const word = "two";\n', "src/late.ts": 'export const late = "late two";\n' });
    await build.make();
    assert.equal(old.exitCode, null, "still running");
    assert.equal(await ended, 0);
    assert.equal(said, "one nothing wait\nlate one\n");
    assert.equal(output(build.command("main")!, root), "two nothing \n");
    assert.deepEqual(readdirSync(dir).sort(), ["claude-adapter.aot", "claude-adapter.json", "main.aot", "main.json", "tool-server.aot", "tool-server.json"]);
  });

  it("give way to plain Bun if they can't be built or don't start", async (t) => {
    const { build, root, dir } = small(t);
    await build.make();
    write(root, { "src/word.ts": 'import "./gone.ts";\nexport const word = "two";\n' });
    await assert.rejects(build.make(), /^Error: error: .*Could not resolve: "\.\/gone\.ts"$/);
    assert.equal(build.command("main"), undefined);
    write(root, { "src/word.ts": 'throw new Error("broken");\nexport const word = "two";\n' });
    await assert.rejects(build.make(), /broken/);
    const making = build.make();
    setTimeout(() => write(root, { "src/word.ts": 'export const word = "three";\n' }), 5);
    await assert.rejects(making, /changed at the same time/);
    assert.equal(build.exists, false);
    assert.ok(!existsSync(join(dir, "new")));
  });
});

it("runs the real worker, tool server and Claude adapter compiled, and plain after a change", async (t) => {
  const dir = folder(t);
  const home = new Home(join(dir, "home"));
  home.init();
  const config = home.config();
  home.saveConfig({ ...config, hub: { port: nextPort() }, worker: { ...config.worker, name: "air" } });
  const build = new Build({ dir: home.path("build") });
  await build.make();

  const start = async () => {
    const { command, args } = withBun(fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "worker");
    const worker = spawn(command, args, { cwd: project(t), env: { ...process.env, CORTANA_HOME: home.dir } });
    t.after(() => worker.kill("SIGKILL"));
    let said = "";
    for (const stream of [worker.stdout, worker.stderr]) stream.on("data", (chunk) => (said += chunk));
    await until(() => said.includes("worker air started"), () => `the worker: ${said}`);
    const compiled = await runsCompiled(worker.pid!);
    const [first] = await checkBackground({ log: () => "", state: async () => ({ installed: true, loaded: true, pid: worker.pid! }) }, false).then((all) => all.filter(({ text }) => text.startsWith("The worker")));
    const ended = new Promise((resolve) => worker.once("close", resolve));
    worker.kill("SIGTERM");
    assert.equal(await ended, 0);
    return { said, compiled, finding: first! };
  };

  const fast = await start();
  assert.equal(fast.compiled, true);
  assert.deepEqual([fast.finding.level, /compiled for this Mac/.test(fast.finding.text)], ["ok", true]);
  assert.doesNotMatch(fast.said, /preloaded|plain Bun/);

  const link = await ToolLink.start(join(dir, "t.sock"), () => build.start("tool-server"), async (tool) => `ran ${tool}`);
  t.after(() => link.close());
  const { command, args, env } = link.server;
  assert.equal(args[0], "--aot-program-file");
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command, args, cwd: project(t), env: Object.fromEntries(env.map(({ name, value }) => [name, value])) }));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), Object.keys(TOOLS));

  const { claude } = build.agents();
  assert.equal(claude.args[0], "--aot-program-file");
  const adapter = startAgentProcess(claude, project(t));
  t.after(() => adapter.stop());
  const { agent } = acp.client({ name: "test" }).connect(adapter.stream);
  const { agentCapabilities } = await adapter.during(agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }));
  assert.ok(agentCapabilities?.sessionCapabilities?.resume);

  // As after an update: what it was made from is no longer what is there.
  const stamp = home.path("build", "main.json");
  writeFileSync(stamp, JSON.stringify({ ...JSON.parse(readFileSync(stamp, "utf8")), fingerprint: "old" }));
  const plain = await start();
  assert.equal(plain.compiled, false);
  assert.match(plain.said, /changed since Cortana was compiled, so the worker runs with plain Bun.*cortana restart/);
  assert.match(plain.finding.text, /with plain Bun.*cortana restart/);
  build.remove();
  assert.equal(existsSync(home.path("build")), false);
});
