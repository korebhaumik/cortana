import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { PermissionFlagsBits as P, type REST } from "discord.js";
import { adapterVersions, isNewer } from "../src/agents/updates.ts";
import { checkAdapter, checkBun, checkHub, checkProject, guarded } from "../src/doctor.ts";
import { checkDiscord, permissionsIn } from "../src/hub/discord-check.ts";
import { KEY, setUp, until } from "./helpers.ts";

const PLACE = { guildId: "1", channelId: "2", ownerId: "3" };
const ALL = P.ViewChannel | P.SendMessages | P.CreatePublicThreads | P.SendMessagesInThreads | P.ReadMessageHistory | P.AttachFiles;

/** Discord's answers, by the end of the address. */
function discord(changes: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    "/applications/@me": { flags: 1 << 19 },
    "/users/@me": { id: "9", username: "cortana" },
    "/channels/2": { type: 0, guild_id: "1", permission_overwrites: [] },
    "/guilds/1/roles": [{ id: "1", permissions: String(ALL) }],
    "/guilds/1/members/9": { roles: [] },
    ...changes,
  };
  const get = async (route: string) => {
    if (answers[route] instanceof Error) throw answers[route];
    return answers[route];
  };
  return { setToken() {}, get } as unknown as REST;
}

describe("cortana doctor", () => {
  it("finds what is wrong with the bot", async () => {
    const check = async (changes?: Record<string, unknown>, place: Parameters<typeof checkDiscord>[1] = PLACE) => {
      const findings = await checkDiscord("token", place, discord(changes));
      return findings.filter(({ level }) => level === "bad").map(({ text }) => text).join("; ");
    };
    assert.equal(await check(), "");
    const notes = async (permissions: bigint) => (await checkDiscord("token", PLACE, discord({ "/guilds/1/roles": [{ id: "1", permissions: String(permissions) }] }))).filter(({ level }) => level === "note");
    assert.match((await notes(ALL))[0]!.text, /give it Manage Threads/);
    assert.deepEqual(await notes(ALL | P.ManageThreads), []);
    assert.match(await check({ "/users/@me": Object.assign(new Error("no"), { status: 401 }) }), /refuses the bot token/);
    assert.match(await check({ "/users/@me": new Error("offline") }), /Can't reach Discord/);
    assert.match(await check({ "/applications/@me": { flags: 0 } }), /Message Content Intent is off/);
    assert.match(await check({ "/channels/2": { type: 2, guild_id: "1" } }), /not a normal text channel/);
    assert.match(await check({ "/channels/2": Object.assign(new Error("no"), { status: 403 }) }), /can't see Cortana's channel/);
    const hidden = { type: 0, guild_id: "1", permission_overwrites: [{ id: "1", allow: "0", deny: String(P.AttachFiles | P.SendMessagesInThreads) }] };
    assert.match(await check({ "/channels/2": hidden }), /lacks: Send Messages In Threads, Attach Files$/);
    const alerts = { ...PLACE, alertsChannelId: "4" };
    assert.equal(await check({ "/channels/4": { type: 0, guild_id: "1" } }, alerts), "");
    assert.match(await check({ "/channels/4": Object.assign(new Error("no"), { status: 403 }) }, alerts), /can't see the alerts channel/);
    const general = { ...PLACE, generalChannelId: "5" };
    assert.equal(await check({ "/channels/5": { type: 0, guild_id: "1" } }, general), "");
    assert.match(await check({ "/channels/5": { ...hidden } }, general), /In the general channel, the bot lacks/);
  });

  it("works out permissions in Discord's order", () => {
    const roles = [{ id: "g", permissions: "1" }, { id: "r", permissions: "2" }, { id: "x", permissions: "4" }];
    assert.equal(permissionsIn("g", "bot", ["r"], roles), 3n);
    assert.equal(permissionsIn("g", "bot", ["r"], roles, [{ id: "g", allow: "0", deny: "3" }, { id: "r", allow: "2", deny: "0" }]), 2n);
    assert.equal(permissionsIn("g", "bot", ["r"], roles, [{ id: "r", allow: "8", deny: "0" }, { id: "bot", allow: "0", deny: "8" }]), 3n);
    assert.ok(permissionsIn("g", "bot", ["a"], [...roles, { id: "a", permissions: String(P.Administrator) }]) & P.SendMessages);
  });

  it("checks this Mac", async (t) => {
    const { repo, hub, git } = await setUp(t);
    const url = `ws://127.0.0.1:${hub.port}`;
    assert.equal((await checkHub(url, KEY)).level, "ok");
    assert.match((await checkHub(url, "wrong", "mini")).text, /hub at mini, but it doesn't accept/);
    assert.match((await checkHub("ws://127.0.0.1:1", KEY)).text, /Is it running/);
    assert.deepEqual(["1.5.0", "1.10.2", "2.0.0", "1.4.5"].map((version) => checkBun(version).level), ["ok", "ok", "ok", "bad"]);

    assert.match((await checkProject("demo", { path: repo }))[0]!.text, /not on GitHub/);
    git("remote", "add", "origin", "git@github.com:me/demo.git");
    assert.match((await checkProject("demo", { path: repo }))[0]!.text, /draft pull request/);
    assert.match((await checkProject("demo", { path: repo, base: "gone" }))[0]!.text, /no branch gone/);
    assert.match((await checkProject("demo", { path: "/nowhere" }))[0]!.text, /doesn't exist/);
    const plain = mkdtempSync(join(tmpdir(), "cortana-plain-"));
    t.after(() => rmSync(plain, { recursive: true }));
    assert.equal((await checkProject("demo", { path: plain }))[0]!.level, "bad");
    assert.equal(guarded("It", join(homedir(), "Documents", "x")).length, 1);
    assert.equal(guarded("It", join(homedir(), "dev", "x")).length, 0);
  });
});

it("warns about a login that is about to end, once a day", async (t) => {
  const expires = new Date(Date.now() + 3.5 * 86_400_000).toISOString();
  const env = await setUp(t, {}, undefined, {}, { check: async (id) => ({ id, ready: true, detail: "signed in", ...(id === "claude" ? { expires } : {}) }) });
  await until(() => env.chat.alerts.length === 1, "the warning");
  assert.match(env.chat.alerts[0]!, /On \*\*air\*\*, the claude login is listed as expiring in 3 days\. To renew it, run `claude auth login`/);
  await env.worker.close();
  env.worker = env.startWorker();
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(env.chat.alerts.length, 1);
});

describe("new versions of Claude's adapter", () => {
  const npm = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  it("compares what is installed with npm", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cortana-adapter-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const file = join(dir, "package.json");
    writeFileSync(file, '{ "version": "0.9.1" }');
    assert.deepEqual(await adapterVersions(npm({ version: "0.10.0" }), file), { installed: "0.9.1", latest: "0.10.0", outdated: true });
    writeFileSync(file, '{ "version": "0.10.0" }'); // Updated while Cortana runs.
    assert.equal((await adapterVersions(npm({ version: "0.10.0" }), file)).outdated, false);
    assert.deepEqual([["1.0.0", "0.99.9"], ["0.10.0", "0.9.9"], ["0.9.9", "0.10.0"], ["0.1.2", "0.1.2-preview.3"]].map(([a, b]) => isNewer(a!, b!)), [true, true, false, false]);
    await assert.rejects(adapterVersions(npm({}, 503), file), /npm answered 503/);
    await assert.rejects(adapterVersions(npm({ version: "1.0.0`; rm -r x" }), file));
    assert.match((await adapterVersions(npm({ version: "0.0.1" }))).installed, /^\d+\.\d+\.\d+/); // The real package.
  });

  it("shows in doctor", async () => {
    const versions = { installed: "0.9.1", latest: "0.10.0" };
    assert.deepEqual(await checkAdapter(async () => ({ ...versions, installed: "0.10.0", outdated: false })), { level: "ok", text: "Claude's adapter 0.10.0 is the newest" });
    const old = await checkAdapter(async () => ({ ...versions, outdated: true }));
    assert.deepEqual([old.level, /0\.10\.0 is out, and this Mac has 0\.9\.1.*bun update --latest/.test(old.text)], ["note", true]);
    assert.match((await checkAdapter(async () => { throw new Error("offline"); })).text, /Can't check.*offline/);
  });

  it("are announced at most once a week, and only by the hub that is active", async (t) => {
    let latest = "0.9.1";
    let active = true;
    let checks = 0;
    const lines: string[] = [];
    const adapter = async () => {
      checks++;
      if (latest === "offline") throw new Error("offline");
      return { installed: "0.9.1", latest, outdated: latest !== "0.9.1" };
    };
    const more = async () => { const seen = checks; await until(() => checks > seen + 2, "more checks"); };
    const { chat, dir } = await setUp(t, {}, undefined, { adapter, checkAdapterMs: 20, mayAct: () => active, log: (line) => lines.push(line) });
    await more();
    active = false;
    latest = "0.10.0";
    await more();
    assert.deepEqual(chat.alerts, []);
    active = true;
    await until(() => chat.alerts.length === 1, "the notice");
    assert.match(chat.alerts[0]!, /Version 0\.10\.0 of Claude's adapter is out, and Cortana has 0\.9\.1.*`bun update --latest @agentclientprotocol\/claude-agent-acp`.*`bun run cortana restart`/);
    await more();
    assert.equal(chat.alerts.length, 1);
    latest = "0.11.0";
    await more();
    assert.equal(chat.alerts.length, 1);
    const database = new DatabaseSync(join(dir, "hub.db"));
    const daysAgo = (days: number) => database.prepare("UPDATE warnings SET at = ? WHERE name = 'claude adapter'").run(Date.now() - days * 86_400_000);
    daysAgo(6);
    await more();
    assert.equal(chat.alerts.length, 1);
    daysAgo(8);
    database.close();
    await until(() => chat.alerts.length === 2, "the notice a week later");
    assert.match(chat.alerts[1]!, /Version 0\.11\.0/);
    latest = "offline";
    await until(() => lines.some((line) => /could not check for a new Claude adapter: offline/.test(line)), "the reason in the log");
    assert.equal(chat.alerts.length, 2);
  });
});
