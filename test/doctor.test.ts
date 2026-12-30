import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PermissionFlagsBits as P, type REST } from "discord.js";
import { checkBun, checkHub, checkProject, guarded } from "../src/doctor.ts";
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
    const check = async (changes?: Record<string, unknown>) => {
      const findings = await checkDiscord("token", PLACE, discord(changes));
      return findings.filter(({ level }) => level === "bad").map(({ text }) => text).join("; ");
    };
    assert.equal(await check(), "");
    assert.match(await check({ "/users/@me": Object.assign(new Error("no"), { status: 401 }) }), /refuses the bot token/);
    assert.match(await check({ "/users/@me": new Error("offline") }), /Can't reach Discord/);
    assert.match(await check({ "/applications/@me": { flags: 0 } }), /Message Content Intent is off/);
    assert.match(await check({ "/channels/2": { type: 2, guild_id: "1" } }), /not a normal text channel/);
    assert.match(await check({ "/channels/2": Object.assign(new Error("no"), { status: 403 }) }), /can't see the server or the channel/);
    const hidden = { type: 0, guild_id: "1", permission_overwrites: [{ id: "1", allow: "0", deny: String(P.AttachFiles | P.SendMessagesInThreads) }] };
    assert.match(await check({ "/channels/2": hidden }), /lacks: Send Messages In Threads, Attach Files$/);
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
  await until(() => env.chat.posts.length === 1, "the warning");
  assert.match(env.chat.posts[0]!, /On \*\*air\*\*, the claude login is listed as expiring in 3 days\. To renew it, run `claude auth login`/);
  await env.worker.close();
  env.worker = env.startWorker();
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(env.chat.posts.length, 1);
});
