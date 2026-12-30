import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configSchema } from "../src/config.ts";
import { onGitHub, PR_URL } from "../test/github.ts";
import { setUp, until, type FakeChat } from "../test/helpers.ts";

/**
 * Checks reviews, questions, attachments and pull requests with the real agents. Discord and GitHub
 * are stand-ins on this Mac, so nothing is published. Uses your plans' quota, about 10 short tasks.
 *   node scripts/check-relay.ts [name of one check]
 */
type Env = Awaited<ReturnType<typeof setUp>>;
/** The real agents, even when this Mac is on battery. */
const REAL = { power: async () => ({ portable: false, onBattery: false }) };
const { opencodeModel } = configSchema.shape.worker.parse({ name: "air", projects: {} });
const WAIT = 150_000;
const finished = (chat: FakeChat, n = 1) => (chat.said(n).match(/^(✅|❌|⏹️|⚠️ The)/gm) ?? []).length;
const done = (env: Env, times = 1, n = 1) => until(() => finished(env.chat, n) >= times, () => `result ${times}: ${env.chat.status(n)}\n${env.chat.said(n)}`, WAIT);
const must = (ok: unknown, what: string) => {
  if (!ok) throw new Error(what);
};
const show = (text: string) => text.replace(/\s*\n\s*/g, " / ").slice(0, 700);

const QUESTION = "Before doing anything, ask me with your question tool whether the colour should be red or blue. Then write only the chosen colour to colour.txt and commit it.";

async function asks(model: string, t: Cleaner): Promise<string> {
  const env = await setUp(t, { opencodeModel }, REAL);
  const { chat, git } = env;
  await chat.command("task", { project: "demo", prompt: QUESTION, model });
  await until(() => chat.cards.length > 0 || finished(chat) > 0, () => `a question: ${chat.status()}`, WAIT);
  must(chat.cards.length, `no card: ${chat.said()}`);
  const card = chat.cards[0]!;
  const blue = card.buttons.find(({ label }) => /blue/i.test(label));
  must(blue, `no blue button: ${JSON.stringify(card)}`);
  await chat.choose(1, blue!.label);
  await done(env);
  const branch = /`((?:feat|fix|chore|docs)\/[^`]+)`/.exec(chat.status())![1]!;
  const colour = git("show", `${branch}:colour.txt`);
  must(/^blue$/i.test(colour.trim()), `wrote ${colour}`);
  return `${show(card.text)} → ${colour.trim()}`;
}

type Cleaner = { after(clean: () => Promise<void>): void };
const CHECKS: Record<string, (t: Cleaner) => Promise<string>> = {
  "claude asks": (t) => asks("haiku", t),
  "antigravity asks": (t) => asks("helium", t),
  "opencode asks": (t) => asks("opencode", t),

  "codex asks in words": async (t) => {
    const env = await setUp(t, {}, REAL);
    await env.chat.command("task", { project: "demo", prompt: "Create colour.txt with my favourite colour in it and commit it. You can't know the colour, so you need to ask me.", model: "sol" });
    await done(env);
    must(/\?/.test(env.chat.said()), `no question: ${env.chat.said()}`);
    const asked = show(env.chat.said());
    await env.chat.reply("thread-1", "It's teal.");
    await done(env, 2);
    must(/1 commit/.test(env.chat.said()), env.chat.said());
    return asked;
  },

  attachments: async (t) => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
    const env = await setUp(t, {}, REAL, {}, { fetch: async (url) => new Response(url.endsWith(".png") ? png : "The password of the day is heliotrope.") });
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "Reply with the single word ready.", model: "haiku" });
    await done(env);
    const file = (name: string) => ({ name, url: `https://cdn.discordapp.com/attachments/1/${name}` });
    await chat.reply("thread-1", "What is the word of the day in the note, and what kind of file is the other one? Don't change anything.", { files: [file("note.txt"), file("dot.png")] });
    await done(env, 2);
    must(/heliotrope/i.test(chat.said()) && /png|image/i.test(chat.said()), chat.said());
    must(!/uncommitted/.test(chat.said()), "the files ended up in the project");
    return show(chat.said());
  },

  "review and pull request": async (t) => {
    const env = await onGitHub(t, {}, REAL);
    const { chat, git, repo, created, edited, remote } = env;
    writeFileSync(join(repo, "package.json"), '{ "type": "module" }\n');
    git("add", "-A");
    git("commit", "-q", "-m", "chore: use modules");
    git("push", "-q", "origin", "main");
    await chat.command("task", { project: "demo", prompt: "Add median.js exporting median(numbers), with exactly this body as a first draft: `return [...numbers].sort()[Math.floor(numbers.length / 2)];`. Commit the draft as it is, without tests. Someone reviews it next, and you then fix the bugs they find.", model: "opus" });
    await done(env);
    must(chat.said().includes(PR_URL), chat.said());
    const [args] = created();
    const value = (name: string) => args![args!.indexOf(name) + 1]!;
    must(!/claude|generated|co-authored|\bAI\b/i.test(value("--title") + value("--body")), `attribution: ${value("--body")}`);
    await chat.choose(1, "Review");
    await until(() => chat.cards.length > 1, () => `findings: ${chat.said()}`, WAIT);
    const findings = chat.threads.get("thread-1")!.at(-1)!;
    must(/sort|compar|lexic|numeric/i.test(findings), findings);
    await chat.choose(2, "Send to author");
    const branch = value("--head");
    await done(env, 3);
    must(Number(remote("rev-list", "--count", `main..${branch}`)) >= 2, `the fix isn't on the branch: ${chat.said()}`);
    must(created().length === 1 && edited().length === 1, "the description wasn't updated once");
    await chat.choose(3, "Review");
    await until(() => chat.cards.length > 3, () => `second findings: ${chat.said()}`, WAIT);
    must(/reviewing this again/.test(chat.said()), "started a new reviewer");
    const second = chat.threads.get("thread-1")!.at(-1)!;
    return `${value("--title")} | ${show(value("--body"))}\n    review: ${show(findings)}\n    second review: ${show(second)}`;
  },
};

const wanted = process.argv.slice(2).join(" ");
const names = Object.keys(CHECKS).filter((name) => name.includes(wanted));
const results = await Promise.all(
  names.map(async (name) => {
    const cleaning: (() => Promise<void>)[] = [];
    const from = Date.now();
    try {
      const detail = await CHECKS[name]!({ after: (clean) => void cleaning.push(clean) });
      console.log(`✔ ${name} | ${((Date.now() - from) / 1000).toFixed(0)}s\n    ${detail}`);
      return true;
    } catch (error) {
      console.log(`✖ ${name} | ${((Date.now() - from) / 1000).toFixed(0)}s\n    ${error instanceof Error ? error.message : error}`);
      return false;
    } finally {
      for (const clean of cleaning) await clean();
    }
  }),
);
console.log(`${results.filter(Boolean).length} of ${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
