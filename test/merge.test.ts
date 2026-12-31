import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { onGitHub, PR_URL } from "./github.ts";
import { until } from "./helpers.ts";

type Env = Awaited<ReturnType<typeof onGitHub>>;

/** A finished task with a draft pull request. */
async function published(t: Parameters<typeof onGitHub>[0]) {
  const env = await onGitHub(t);
  await env.task("WRITE a.txt");
  await until(() => env.chat.statusButtons().includes("Merge"), "the buttons");
  return { ...env, head: env.remote("rev-parse", env.created()[0]![env.created()[0]!.indexOf("--head") + 1]!) };
}

/** Presses the button that the last answer showed. */
const agree = ({ chat }: Pick<Env, "chat">) => chat.pressListed(chat.listButtons[0]!);

describe("merging from Discord", { concurrency: 4 }, () => {
  it("merges a draft only after you confirm, and only what you saw", async (t) => {
    const env = await published(t);
    const { chat, changed, head } = env;
    assert.deepEqual(chat.statusButtons(), ["Open pull request", "Mark ready", "Merge"]);

    const question = await chat.pressStatus(1, "Merge");
    assert.match(question, /Merge this into `main`\?/);
    assert.match(question, /Squash into one commit, after marking it as ready/); // Merge commits aren't allowed there.
    assert.match(question, /\*\*Checks\*\* · none/);
    assert.doesNotMatch(question, /⚠️/);
    assert.deepEqual(changed(), []);

    const [button] = chat.listButtons;
    assert.match(await chat.pressListed(button!), /Merged into `main`/);
    assert.deepEqual(chat.listButtons, []); // The answer replaces the question.
    assert.deepEqual(changed(), [["ready", PR_URL], ["merge", PR_URL, "--squash", "--match-head-commit", head]]);
    await until(() => chat.said().includes("🔀 Merged into `main`."), "the note in the thread");
    await until(() => /\*\*Pull request\*\* · Merged/.test(chat.status()), "the post");
    assert.deepEqual(chat.statusButtons(), ["Open pull request"]);
    assert.match(await chat.command("waiting"), /^Nothing is waiting on you/);

    assert.match(await chat.pressListed(button!), /already merged/);
    assert.equal(changed().length, 2);
  });

  it("marks it as ready without merging", async (t) => {
    const env = await published(t);
    const { chat, changed } = env;
    assert.match(await chat.pressStatus(1, "Mark ready"), /Mark this as ready for review\?/);
    assert.deepEqual(changed(), []);
    assert.match(await agree(env), /ready for review now/);
    assert.deepEqual(changed(), [["ready", PR_URL]]);
    await until(() => /Ready for review/.test(chat.status()), "the post");
    assert.deepEqual(chat.statusButtons(), ["Open pull request", "Merge"]);
  });

  it("warns about what speaks against it", async (t) => {
    const { chat, set, git, created } = await published(t);
    const args = created()[0]!;
    const branch = args[args.indexOf("--head") + 1]!;
    // One commit that only this Mac has.
    git("update-ref", `refs/heads/${branch}`, git("commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "feat: more").toString().trim());
    set({
      pull: {
        baseRefName: "feat/earlier",
        reviewDecision: "CHANGES_REQUESTED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }, { status: "IN_PROGRESS", conclusion: "" }, { state: "SUCCESS" }],
      },
    });
    const question = await chat.pressStatus(1, "Merge");
    for (const part of ["1 of 3 passed", "1 check failed", "1 check still running", "asked for changes", "into `feat/earlier`, not into the main branch", "1 commit of this task is only on"]) {
      assert.ok(question.includes(part), `${part} in ${question}`);
    }
    set({ pull: { mergeable: "CONFLICTING" } });
    chat.listButtons = [];
    assert.match(await chat.pressStatus(1, "Merge"), /has conflicts with `main`/);
    assert.deepEqual(chat.listButtons, []);
  });

  it("doesn't merge commits that you haven't seen", async (t) => {
    const env = await published(t);
    const { chat, changed } = env;
    await chat.pressStatus(1, "Merge");
    const [button] = chat.listButtons;
    await chat.reply("thread-1", "WRITE b.txt");
    await until(() => chat.said().includes("Wrote b.txt"), "the second change");
    assert.match(await chat.pressListed(button!), /new commits since you looked/);
    assert.deepEqual(changed(), []);
  });

  it("does nothing while the task works, or for someone else", async (t) => {
    const env = await published(t);
    const { chat, changed } = env;
    await chat.pressStatus(1, "Merge");
    const [button] = chat.listButtons;
    assert.match(await chat.pressListed(button!, { userId: "stranger" }), /belongs to someone else/);
    await chat.reply("thread-1", "SLEEP 1");
    await until(() => chat.working(), "the agent");
    assert.ok(!chat.statusButtons().includes("Merge"));
    assert.match(await chat.pressListed(button!), /working again/);
    assert.deepEqual(changed(), []);
  });

  it("says why GitHub refused, or that it waits in a queue", async (t) => {
    const env = await published(t);
    const { chat, set } = env;
    set({ refuses: "X Pull request #1 is not mergeable: the base branch policy prohibits the merge.\nTo use administrator privileges, add the `--admin` flag." });
    await chat.pressStatus(1, "Merge");
    const answer = await agree(env);
    assert.match(answer, /couldn't merge it: the repository's rules don't allow it yet/);
    assert.doesNotMatch(answer, /admin/);
    await until(() => !chat.statusButtons().includes("Mark ready"), "that it is ready");
    set({ queue: true });
    await chat.pressStatus(1, "Merge");
    assert.match(await agree(env), /hasn't merged it yet/);
    assert.ok(chat.statusButtons().includes("Merge"));
  });

  it("notices what you did on GitHub", async (t) => {
    const { chat, set } = await published(t);
    set({ down: true });
    assert.match(await chat.pressStatus(1, "Merge"), /couldn't check the pull request/);
    set({ pr: "CLOSED" });
    assert.match(await chat.pressStatus(1, "Merge"), /closed on GitHub/);
    set({ pr: "MERGED" });
    assert.match(await chat.pressStatus(1, "Merge"), /already merged/);
    await until(() => !chat.statusButtons().includes("Merge"), "the button to go");
  });
});
