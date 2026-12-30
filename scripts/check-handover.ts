/**
 * Runs two hubs as separate processes, freezes them or cuts them off at random, and checks that an
 * outdated one never acts. Freezing stands in for a Mac that sleeps. Uses no agents and no Discord.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hub } from "../src/hub/hub.ts";
import { Keeper } from "../src/hub/keeper.ts";
import type { Board, Note } from "../src/hub/lease.ts";
import { HubStore } from "../src/store/hub-store.ts";

const RUNS = 4;
const RUN_MS = 40_000;
const HOSTS = ["a", "b"];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A hub that does nothing but note when it would act. */
async function hub(dir: string, host: string, url: string): Promise<void> {
  const database = join(dir, `${host}.db`);
  const store = new HubStore(database);
  for (const name of HOSTS) {
    store.addHost(name, name);
    store.setStandby(name, true);
  }
  store.close();
  const call = async (op: string, ...args: unknown[]) => {
    const response = await fetch(`${url}/${host}/${op}`, { method: "POST", body: JSON.stringify(args), signal: AbortSignal.timeout(300) });
    if (!response.ok) throw new Error("offline");
    return response.json();
  };
  const board = Object.fromEntries(["read", "post", "edit", "remove"].map((op) => [op, (...args: unknown[]) => call(op, ...args)])) as unknown as Board;
  await Keeper.start({
    board,
    host,
    key: host,
    port: 1,
    address: () => "127.0.0.1:1",
    database,
    memory: join(dir, `${host}.md`),
    times: { renewMs: 60, lookMs: 30, giveUpMs: 300, takeOverMs: 700, releasedMs: 250, settleMs: 40, steadyMs: 100, pauseMs: 500 },
    startHub: async ({ term, mayAct }) => {
      const acting = setInterval(() => {
        if (mayAct()) appendFileSync(join(dir, "acts"), `${process.hrtime.bigint()} ${term} ${host}\n`);
      }, 2);
      return { paired: true, main: undefined, term, busy: false, port: 1, setTerm() {}, announce() {}, close: async () => clearInterval(acting) } as unknown as Hub;
    },
  });
}

async function run(number: number): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "cortana-handover-"));
  const notes: Note[] = [];
  const cut = new Set<string>();
  let ids = 0;
  const board: Record<string, (id: string, text: string) => unknown> = {
    read: () => notes.map((note) => ({ ...note })),
    post: (text) => (notes.push({ id: String(++ids), text, at: Date.now() }), String(ids)),
    edit: (id, text) => !!notes.find((note) => note.id === id && ((note.text = text), true)),
    remove: (id) => void (notes.some((note) => note.id === id) && notes.splice(notes.findIndex((note) => note.id === id), 1)),
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const [, host = "", op = ""] = request.url!.split("/");
    await wait(Math.random() * 15);
    if (cut.has(host)) return void response.writeHead(500).end();
    const [first, second] = JSON.parse(body) as string[];
    const answer = board[op]!(first!, second!) ?? null;
    await wait(Math.random() * 15);
    response.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = fileURLToPath(import.meta.url);
  const hubs = HOSTS.map((host) => ({ host, child: spawn(process.execPath, ["--disable-warning=ExperimentalWarning", file, "hub", dir, host, url], { stdio: "inherit" }) }));
  let trouble = 0;
  try {
    await wait(1500);
    for (const end = Date.now() + RUN_MS; Date.now() < end; trouble++) {
      const { host, child } = hubs[Math.floor(Math.random() * hubs.length)]!;
      const ms = 100 + Math.random() * 1500;
      const freeze = Math.random() < 0.6;
      if (freeze) child.kill("SIGSTOP");
      else cut.add(host);
      await wait(ms);
      child.kill("SIGCONT");
      cut.delete(host);
      await wait(Math.random() * 500);
    }
  } finally {
    for (const { child } of hubs) child.kill("SIGKILL");
    server.close();
  }
  const acts = readFileSync(join(dir, "acts"), "utf8").trim().split("\n").map((line) => line.split(" "));
  acts.sort(([a], [b]) => (BigInt(a!) < BigInt(b!) ? -1 : 1));
  let latest = 0;
  let late = 0;
  const terms = new Set<string>();
  for (const [, term] of acts) {
    if (Number(term) < latest) late++;
    latest = Math.max(latest, Number(term));
    terms.add(term!);
  }
  const ok = late === 0 && terms.size > 2;
  console.log(`${ok ? "✔" : "✖"} run ${number}: ${trouble} breakdowns, ${terms.size} changes of hub, ${late} of ${acts.length} acts by an outdated hub`);
  if (ok) rmSync(dir, { recursive: true, force: true });
  else console.log(`  See ${dir}`);
  return ok;
}

const [role, ...args] = process.argv.slice(2);
if (role === "hub") await hub(args[0]!, args[1]!, args[2]!);
else {
  const results = await Promise.all(Array.from({ length: RUNS }, (_, n) => run(n + 1)));
  process.exit(results.every(Boolean) ? 0 : 1);
}
