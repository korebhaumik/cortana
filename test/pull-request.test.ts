import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "../src/worker/pull-request.ts";
import { onGitHub, PR_URL as URL_1 } from "./github.ts";
import { setUp, until } from "./helpers.ts";

describe("draft pull requests", { concurrency: 4 }, () => {
  it("opens one draft, then updates it, and never touches main", async (t) => {
    const { chat, remote, created, edited, branches, task, set } = await onGitHub(t);
    const main = remote("rev-parse", "main");
    await task("WRITE a.txt");
    await until(() => chat.said().includes(`[Open pull request](${URL_1})`), "the link");
    assert.deepEqual(chat.statuses.get("status-1")!.buttons.slice(0, 1), [{ label: "Open pull request", url: URL_1 }]);
    assert.match(chat.said(), /Wrote a.txt/); // The summary, not the description.
    assert.doesNotMatch(chat.said(), /## What/);
    const [args] = created();
    const value = (name: string) => args![args!.indexOf(name) + 1];
    assert.ok(args!.includes("--draft"));
    assert.deepEqual([value("--repo"), value("--base"), value("--title"), value("--body")], ["me/demo", "main", "feat(demo): add a file", "## What\nAdds a file."]);
    const branch = value("--head")!;
    assert.deepEqual(branches().sort(), [branch, "main"].sort());

    await chat.reply("thread-1", "WRITE b.txt");
    await until(() => chat.said().includes("Wrote b.txt"), "the second change");
    assert.equal(remote("rev-list", "--count", `main..${branch}`), "2");
    assert.equal(created().length, 1);
    assert.equal(edited().length, 1); // The description covers the new commit too.

    set({ body: "My own words" });
    await chat.reply("thread-1", "WRITE d.txt");
    await until(() => chat.said().includes("Wrote d.txt"), "the third change");
    assert.equal(edited().length, 1);

    set({ pr: "MERGED" });
    await chat.reply("thread-1", "WRITE c.txt");
    await until(() => chat.said().includes("already merged"), "the explanation");
    assert.equal(remote("rev-list", "--count", `main..${branch}`), "3");
    assert.equal(remote("rev-parse", "main"), main);
  });

  it("names it after the first commit when the agent only chats", async (t) => {
    const { chat, created, task } = await onGitHub(t);
    await task("WRITE a.txt", "sol");
    await until(() => chat.said().includes(URL_1), "the link");
    assert.ok(created()[0]!.includes("feat: add a.txt"));
  });

  it("keeps the branch here when it can't or shouldn't publish", async (t) => {
    const { chat, git, repo, branches, created, task, set } = await onGitHub(t);
    set({ permission: "READ" });
    await task("WRITE a.txt");
    await until(() => chat.said().includes("can't push to me/demo"), "no access");
    set({});
    await task(`WRITE ghp_${"a1B2".repeat(9)}.txt`);
    await until(() => chat.said(2).includes("seem to contain a key"), "the key");
    writeFileSync(join(repo, "private.txt"), "mine\n");
    git("add", "-A");
    git("commit", "-q", "-m", "chore: not published");
    await task("WRITE c.txt");
    await until(() => chat.said(3).includes("commits that aren't on GitHub"), "the local commit");
    assert.deepEqual(branches(), ["main"]);
    assert.equal(created().length, 0);
  });

  it("does nothing without commits, or when turned off", async (t) => {
    const { chat, branches, task } = await onGitHub(t, { pullRequests: false });
    await task("WRITE a.txt");
    await until(() => chat.said().includes("Wrote a.txt"), "the task");
    assert.doesNotMatch(chat.said(), /pull request/i);
    assert.deepEqual(branches(), ["main"]);
  });

  it("says so when the project isn't on GitHub", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("No pull request: the project has no GitHub remote"), "the reason");
  });
});

it("reads titles, and takes out attribution", () => {
  assert.deepEqual(parse("```\n# fix: a bug\n\nBody\n```"), { title: "fix: a bug", body: "Body" });
  assert.deepEqual(parse("**Title:** `feat(x): y`\n\nText\nGenerated with Codex"), { title: "feat(x): y", body: "Text" });
  assert.equal(parse("Here you go!\n\nfix: a bug"), undefined);
  assert.equal(parse(""), undefined);
});
