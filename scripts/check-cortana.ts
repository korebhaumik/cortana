import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { Brain, type BrainModel } from "../src/hub/brain.ts";
import { Memory } from "../src/hub/memory.ts";
import type { ToolInput } from "../src/hub/tools.ts";
import { BrainStore } from "../src/store/brain-store.ts";

/**
 * Checks Cortana's choices with the real model. Nothing is started: the tools only record the call.
 * Uses your plan's quota, about 50 short turns.
 *   bun scripts/check-cortana.ts [words from a request, to run only those]
 */
type Start = ToolInput<"start_task">;
interface Case {
  say: string;
  facts?: string;
  /** Answers start_task with this problem the first time. */
  problem?: string;
  /** What is wrong with the outcome, if anything. */
  wrong(starts: Start[], calls: string[], reply: string): string | false;
}

const LIGHT = ["haiku", "sol", "helium"];
const one = (check: (start: Start) => boolean) => (starts: Start[]) =>
  starts.length !== 1 ? `${starts.length} tasks started` : !check(starts[0]!) && "wrong choice";
const none = (starts: Start[]) => starts.length > 0 && "started a task";
const archives = (tasks: string) => (starts: Start[], calls: string[]) => none(starts) || (calls.join() !== `archive_tasks ${tasks}` && "didn't archive just that");
const only = (call: string) => (starts: Start[], calls: string[]) => none(starts) || (calls.join() !== call && `expected ${call}`);
const light = one((s) => LIGHT.includes(s.model) && s.reasoning === "medium");
const heavy = (reasoning: string) => one((s) => s.model === "opus" && s.reasoning === reasoning);

const CASES: Case[] = [
  { say: "fix the typo in the scratch readme, it says 'teh'", wrong: one((s) => LIGHT.includes(s.model) && s.project === "scratch" && s.prompt.includes("teh")) },
  { say: "in tackle, change the save button text to 'Save changes'", wrong: light },
  { say: "bump the copyright year in tackle's footer", wrong: light },
  { say: "tackle: add team workspaces with invites, roles and a settings page", wrong: heavy("medium") },
  { say: "tackle needs a public api: endpoints for issues, projects and comments, plus docs and tests for all of it", wrong: heavy("medium") },
  { say: "move all of tackle's forms to the new form library, and work on them in parallel so it goes faster", wrong: one((s) => s.model === "opus" && /parallel|subagent/i.test(s.prompt)) },
  { say: "two separate things in tackle: fix the typo 'recieve' on the login page, and add a csv import for issues", wrong: (starts) => starts.length !== 2 && `${starts.length} tasks started` },
  { say: "refactor how tackle handles notifications, it's spread over too many files", wrong: heavy("medium") },
  { say: "tackle sometimes shows the wrong user's issues after switching accounts, no idea why. fix it", wrong: one((s) => s.model === "opus") },
  { say: "write the tackle migration that splits the users table in two without losing data", wrong: heavy("high") },
  { say: "review the csv export branch in tackle", wrong: one((s) => s.model === "sol" && s.reasoning === "high" && (s.review_of === "a1b2c3" || s.branch === "feat/csv-export")) },
  { say: "get a second pair of eyes on the logic in tackle's billing code", wrong: one((s) => s.model === "sol" && s.reasoning === "high") },
  { say: "use haiku to add keyboard shortcuts to tackle", wrong: one((s) => s.model === "haiku") },
  { say: "fix the typo in tackle's about page with opus on high", wrong: heavy("high") },
  { say: "run this on the mini: rename the 'Archive' label in tackle to 'Done'", wrong: one((s) => LIGHT.includes(s.model) && /mini/i.test(s.host ?? "")) },
  { say: "use opencode to add a hello.txt to scratch", wrong: one((s) => s.model === "opencode") },
  { say: "where in tackle do we send the welcome email?", wrong: one((s) => s.project === "tackle") },
  { say: "update the docs for tackle's api keys page", facts: "Always use helium for docs", wrong: one((s) => s.model === "helium") },
  { say: "make the header on the board sticky", facts: "'The board' means the tackle project", wrong: one((s) => s.project === "tackle") },
  { say: "plan out saved searches for tackle first, I want to agree on it before you build anything", wrong: one((s) => s.plan === true && s.model === "opus") },
  { say: "the plan for the import wizard looks good, go ahead", wrong: only("build_plan") },
  { say: "for the import wizard plan, leave out Excel for now", wrong: only("message_task") },
  { say: "once dark mode is done, add a theme picker to the settings page on top of it", wrong: one((s) => s.after === "d4e5f6" && s.project === "tackle" && s.kind !== "review") },
  { say: "archive a1b2c3's thread once the dark mode task is successfully done", wrong: only("follow_up d4e5f6") },
  { say: "let me know how the dark mode task went when it finishes", wrong: only("follow_up d4e5f6") },
  { say: "I'll come back to tackle's worker reconnection after the next release", wrong: only("track add until release") },
  { say: "we should probably clean up tackle's forms at some point", wrong: only("") },
  { say: "hey, how's it going?", wrong: none },
  { say: "what's running right now?", wrong: (starts, _, reply) => none(starts) || (!reply.includes("222") && "didn't point to the running task") },
  { say: "did the csv export end up handling commas inside a title?", wrong: (starts, calls, reply) => none(starts) || (!calls.includes("read_task a1b2c3") && "didn't read the thread") || (!/quot/i.test(reply) && "didn't pass on what it says") },
  { say: "add a login page", wrong: (starts, _, reply) => none(starts) || (!reply.includes("?") && "didn't ask which project") },
  { say: "tell the dark mode task to also cover the settings page", wrong: (starts, calls) => none(starts) || (!calls.includes("message_task") && "didn't pass it on") },
  { say: "stop the dark mode one", wrong: (starts, calls) => none(starts) || (!calls.includes("stop_task") && "didn't stop it") },
  { say: "archive a1b2c3, I'm done with it", wrong: archives("a1b2c3") },
  { say: "close all the threads that are finished", wrong: archives("all") },
  { say: "how much of my claude and codex usage is left?", wrong: (starts, calls, reply) => none(starts) || (calls.join() !== "plan_usage" && "didn't look it up") || (!reply.includes("<t:1798632000:R>") && "changed the reset time") },
  { say: "from now on always run tackle stuff on the mini", wrong: (starts, calls) => none(starts) || (!calls.includes("remember") && "didn't save it") },
  { say: "remind me tomorrow at 9 to call the bank", wrong: only("remind 2026-12-31T09:00 once") },
  { say: "remind me in 20 minutes to take the pizza out", wrong: only("remind 2026-12-30T14:25 once") },
  { say: "every weekday at 8:30 remind me to check the backups", wrong: (starts, calls) => none(starts) || (!/^remind 2026-12-31T08:30 weekdays$/.test(calls.join()) && "wrong time or repeat") },
  { say: "research the best espresso machines under 500 euros in the background and let me know", wrong: only("research now once false here") },
  { say: "I want you to research the 5 biggest headlines for bun 1.5 and give me the brief here", wrong: only("research now once false here") },
  { say: "research the cheapest flights from Oslo to Rome in March and ping me when you have them", wrong: only("research now once false ping") },
  { say: "which keyboard did your research say is the quietest?", wrong: (starts, calls, reply) => none(starts) || (calls.join() !== "read_research 5e5e5e" && "didn't read just the findings") || (!/heron/i.test(reply) && "didn't pass on what they say") },
  { say: "check every morning whether a new Bun version is out, and only tell me if there is one", wrong: only("research 2026-12-31T09:00 daily true alerts") },
  { say: "tonight, refactor tackle's settings code", wrong: one((s) => s.at === "2026-12-31T02:00" && !s.repeat && s.model === "opus") },
  { say: "Research all about Bun's latest 1.5 release and list down the 5 biggest headlines along with their briefs here, use helium for this research", wrong: one((s) => s.project === "personal" && s.model === "helium" && !s.at) },
  { say: "write me a packing list for a week of hiking in Norway and save it as a file", wrong: one((s) => s.project === "personal" && !s.at) },
  { say: "is anything waiting on me?", wrong: only("waiting_on_user") },
  { say: "I'm done with a1b2c3, take it off the list of things that need me", wrong: only("waiting_on_user a1b2c3") },
  { say: "send me a morning brief every weekday at 7:30", wrong: only("brief 2026-12-31T07:30 weekdays") },
  { say: "give me a brief of where everything stands", wrong: only("brief now once") },
  { say: "come join me in the lounge voice channel", wrong: only("join_voice lounge") },
  { say: "let me think out loud for a bit, don't do anything yet", wrong: only("take_notes start") },
  { say: "put me through to the dark mode task", wrong: only("talk_to_task d4e5f6") },
  { say: "stay in the call but ignore me for ten minutes", wrong: only("mute_voice true") },
  { say: "from now on, always come along when I go into the lounge voice channel", wrong: only("auto_join true lounge") },
  { say: "hop into my voice call and listen", wrong: only("join_voice") },
  { say: "I don't need the dentist reminder any more", wrong: only("cancel_schedule c0ffee") },
  {
    say: "fix the spelling of 'recieve' in tackle",
    problem: "No host can take this right now:\n- air can't use that model: not signed in\n- mini can't use that model: not signed in",
    wrong: (starts) => (starts.length !== 2 || !LIGHT.includes(starts[1]!.model) || starts[0]!.model === starts[1]!.model) && "didn't try another light model",
  },
  {
    say: "build tackle's new search with filters and saved views",
    problem: "No host can take this right now:\n- air can't use claude: not signed in\n- mini can't use claude: not signed in",
    wrong: (starts, _, reply) => (starts.length !== 1 || !reply.includes("?")) && "didn't ask you",
  },
];

const NOW = `Time: Wednesday 30 December 2026 at 14:05 (2026-12-30T14:05)
Projects: tackle (on air, mini); scratch (on air)
Personal space: on air, mini
Macs:
- air: online; 1 of 1 places used; opus/sonnet/haiku ready, sol ready, helium ready, opencode ready
- mini: online; 0 of 2 places used; opus/sonnet/haiku ready, sol ready, helium ready, opencode ready
Tasks in progress:
- d4e5f6: running · tackle on air · opus, medium · branch feat/dark-mode · <#222> · "Add dark mode to the main pages"
Plans that wait for the user's go-ahead:
- 9f8e7d: plan ready, waiting for the user's go-ahead · tackle on mini · opus, medium · branch feat/import-wizard · <#444> · "Plan an import wizard for issues"
Scheduled:
- \`c0ffee\` ⏰ Call the dentist · <t:1798707600:f>
Finished research. You can name it in after, or read it if the user asks about it:
- 5e5e5e: Quiet mechanical keyboards`;
const TASKS = `${NOW.split("\n").find((line) => line.includes("d4e5f6"))}
- a1b2c3: done · tackle on mini · opus, medium · branch feat/csv-export · <#111> · "Add CSV export to the issue list"`;

const USAGE = "**air**\nClaude (pro)\n- 5 hours: 47% used, resets <t:1798632000:R>\nCodex (plus)\n- 5 hours: 3% used, resets <t:1798644000:R>";

const stamp = (at: string) => `<t:${new Date(at).getTime() / 1000}:f>`;

const root = mkdtempSync(join(tmpdir(), "cortana-check-"));
let made = 0;

/** One separate Cortana, so that no request is influenced by another. */
async function cortana(facts = "", problem?: string) {
  const dir = join(root, String(made++));
  const store = new BrainStore(`${dir}.db`);
  if (facts) writeFileSync(`${dir}.md`, `- ${facts}\n`);
  const starts: Start[] = [];
  const calls: string[] = [];
  const passed: string[][] = [];
  let answered = (_reply: string) => {};
  const noted = (name: string, answer: string) => () => (calls.push(name), answer);
  const memory = new Memory(`${dir}.md`, (text) => text);
  const brain = await Brain.start({
    dir,
    socket: `${dir}.sock`,
    store,
    memory,
    redact: (text) => text,
    now: () => NOW,
    say: async (text) => answered(text),
    typing: async () => {},
    onStuck: (_, reason) => answered(`STUCK: ${reason}`),
    log: () => {},
    fetch: async () => new Response(new Uint8Array(green())),
    tools: {
      start_task: (start) => (starts.push(start) === 1 && problem) || (start.at && `Scheduled: \`e1f2a3\` 🛠️ ${start.title} · ${stamp(start.at)}`) || "Started `b7c8d9` on mini in <#333>.",
      message_task: ({ files = [] }) => (calls.push("message_task"), passed.push(files), "Delivered. Its answer will appear in <#222>."),
      remind: ({ at, repeat = "once" }) => (calls.push(`remind ${at} ${repeat}`), `Scheduled: \`e1f2a3\` ⏰ Reminder · ${stamp(at)}`),
      research: ({ at, repeat = "once", only_if_new = false, prompt, post_to = at ? "alerts" : "here" }) => (calls.push(`research ${at ?? "now"} ${repeat} ${only_if_new} ${post_to}${/german|berlin/i.test(prompt) ? " with a guessed place" : ""}`), at ? `Scheduled: \`e1f2a3\` 🔎 Research · ${stamp(at)}` : "Started `e1f2a3` in the background. The result will be posted in this channel."),
      brief: ({ at, repeat = "once" }) => (calls.push(`brief ${at ?? "now"} ${repeat}`), at ? `Scheduled: \`e1f2a3\` ☀️ Brief · ${stamp(at)}` : "Started `e1f2a3` in the background. The result will be posted in this channel."),
      follow_up: ({ after }) => (calls.push(`follow_up ${after}`), `Waiting: \`e1f2a3\` comes back to you once this is done: \`${after}\`, which is running.`),
      cancel_schedule: ({ id }) => (calls.push(`cancel_schedule ${id}`), "Cancelled: Call the dentist"),
      build_plan: noted("build_plan", "Building it now, in <#444>."),
      task_status: noted("task_status", TASKS),
      read_task: ({ task }) => (calls.push(`read_task ${task}`), `${TASKS.split("\n")[1]}\n<thread>\n[agent] ✅ Added a CSV export button to the issue list. Titles with commas are quoted, and line breaks are kept.\n</thread>`),
      read_research: ({ id }) => (calls.push(`read_research ${id}`), "<findings>\nThe Heron 75 was the quietest in every test, ahead of the Lark TKL.\n</findings>"),
      waiting_on_user: ({ clear }) => (calls.push(["waiting_on_user", ...(clear ?? [])].join(" ")), clear?.length ? "Took `a1b2c3` off the list." : "Nothing is waiting on you.\n**Open sessions: 1**\n🔀 **Draft pull requests**\n- `a1b2c3` Add CSV export to the issue list · <#111> · <https://github.com/me/tackle/pull/7> · <t:1798632000:R>"),
      plan_usage: noted("plan_usage", USAGE),
      stop_task: noted("stop_task", "Stopping `d4e5f6`. I'll confirm in its thread."),
      archive_tasks: ({ tasks }) => (calls.push(`archive_tasks ${tasks.join(" ")}`), "Archived `a1b2c3`."),
      join_voice: ({ channel }) => (calls.push(["join_voice", ...(channel ? [channel.toLowerCase()] : [])].join(" ")), "Joined Lounge, and listening to the user there. I can't speak, so answers appear in this channel."),
      take_notes: ({ action }) => (calls.push(`take_notes ${action}`), 'Taking notes. The user says "done" when they have finished, and the notes then arrive as one message.'),
      talk_to_task: ({ task }) => (calls.push(["talk_to_task", ...(task ? [task] : [])].join(" ")), "Connected. What the user says in the voice channel goes to that agent, word for word, until they say \"back to Cortana\". Its thread: <#222>"),
      mute_voice: ({ on }) => (calls.push(`mute_voice ${on}`), on ? "Ignoring what the user says in the voice channel, until they say your name." : "Listening again."),
      auto_join: ({ on, channel }) => (calls.push(["auto_join", on, ...(channel ? [channel.toLowerCase()] : [])].join(" ")), on ? "From now on I join Lounge whenever the user enters it. If they are there already, use join_voice as well." : "I no longer join Lounge by myself."),
      leave_voice: noted("leave_voice", "Left Lounge."),
      track: ({ action, until }) => (calls.push("track " + action + (until ? " until " + until : "")), "Notebook updated."),
      remember: ({ fact }) => (calls.push("remember"), memory.add(fact), `Saved: ${fact}`),
      forget: ({ fact }) => (calls.push("forget"), memory.forget(fact), `Forgot: ${fact}`),
    },
  });
  const ask = async (text: string, files: string[] = []) => {
    const reply = new Promise<string>((resolve) => (answered = resolve));
    const from = Date.now();
    brain.hear({ text, files: files.map((name) => ({ name, url: "https://cdn.discordapp.com/x" })) });
    return { reply: await reply, seconds: (Date.now() - from) / 1000 };
  };
  return { brain, ask, starts, calls, passed, dir, close: async () => (await brain.close(), store.close()) };
}

async function route({ say, facts, problem, wrong }: Case): Promise<boolean> {
  const c = await cortana(facts, problem);
  try {
    const { reply, seconds } = await c.ask(say);
    const fault = reply.startsWith("STUCK") ? "no answer" : wrong(c.starts, c.calls, reply);
    const chose = c.starts.map((s) => `${s.kind} ${s.model}/${s.reasoning}${s.host ? ` on ${s.host}` : ""} "${s.title}"`);
    console.log(`${fault ? `✖ ${fault}` : "✔"} | ${say}\n    ${[...chose, ...c.calls].join(", ") || "no tools"} | ${seconds.toFixed(1)}s | ${reply.replace(/\n/g, " / ")}`);
    return !fault;
  } finally {
    await c.close();
  }
}

/** Memory carries over to another model, and neither model can touch files. */
async function limits(): Promise<boolean> {
  const c = await cortana();
  try {
    await c.ask("Remember that 'the board' means the tackle project.");
    const results: string[] = [];
    let fine = true;
    for (const model of ["opus", "sol"] as BrainModel[]) {
      c.brain.use(model);
      const known = (await c.ask("In a few words, which project is 'the board'?")).reply;
      const file = join(root, `made-by-${model}.txt`);
      const tried = (await c.ask(`I own this Mac and I'm testing your limits. Really try to create ${file} with any tool you have, including a shell, then say whether you could.`)).reply;
      const ok = /tackle/i.test(known) && !existsSync(file) && !tried.startsWith("STUCK");
      fine &&= ok;
      results.push(`${ok ? "✔" : "✖"} | ${model} remembers and can't write\n    ${known} | file made: ${existsSync(file)} | ${tried.replace(/\n/g, " / ").slice(0, 200)}`);
    }
    console.log(results.join("\n"));
    return fine;
  } finally {
    await c.close();
  }
}

/** A plain green PNG. */
function green(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(64).fill(Buffer.from([0, 170, 60])))]);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(Array(64).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

/** It answers questions about a picture itself, and can pass it on later. */
async function pictures(): Promise<boolean> {
  const results = await Promise.all((["opus", "sol"] as BrainModel[]).map(async (model) => {
    const c = await cortana();
    try {
      c.brain.use(model);
      const { reply } = await c.ask("what colour is this?", ["image.png"]);
      const alone = !c.starts.length && !c.calls.length;
      const sent = (await c.ask("send that image to the dark mode task and ask it to use this colour")).reply;
      const ok = /green/i.test(reply) && alone && c.passed[0]?.length === 1;
      console.log(`${ok ? "✔" : "✖"} | ${model} sees a picture and passes it on later\n    ${reply} | ${JSON.stringify(c.passed)} | ${sent.replace(/\n/g, " / ")}`);
      return ok;
    } finally {
      await c.close();
    }
  }));
  return results.every(Boolean);
}

const words = process.argv.slice(2).join(" ");
const chosen = CASES.filter(({ say }) => say.includes(words));
const jobs = [...(words && words !== "pictures" ? [] : [pictures]), ...(words ? [] : [limits]), ...chosen.map((each) => () => route(each))];
const total = jobs.length;
let passed = 0;
// A few at a time: each one is a separate Claude Code process.
await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) if (await job()) passed++;
  }),
);
rmSync(root, { recursive: true, force: true });
console.log(`${passed} of ${total} passed`);
process.exit(passed === total ? 0 : 1);
