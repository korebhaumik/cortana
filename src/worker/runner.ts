import { randomBytes } from "node:crypto";
import type { Hold } from "../awake.ts";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentCommand, AgentId } from "../agents/commands.ts";
import { resetOf, usedUp, type UsedUp } from "../agents/limits.ts";
import { profileFor, REVIEW_MODELS, reviewProfileFor, type ModelName } from "../agents/profiles.ts";
import type { Readiness } from "../agents/readiness.ts";
import type { Answer, Question } from "../agents/questions.ts";
import { AgentSession, nextText } from "../agents/session.ts";
import { removeSession } from "../agents/remove.ts";
import { Steps } from "../agents/steps.ts";
import { PLAN_AGENTS, type PlanAgent } from "../agents/usage.ts";
import type { WorkerConfig } from "../config.ts";
import type { Fetch } from "../hub/images.ts";
import { clip } from "../hub/text.ts";
import { isActive, PERSONAL, type AgentUsage, type AnswerMessage, type Cleaned, type Discarded, type FileLink, type FinalState, type Leftover, type Picked, type Reasoning, type Survey, type TaskEvent, type TaskMode, type TaskStart } from "../protocol.ts";
import type { Following, WorkerStore, WorkerTask } from "../store/worker-store.ts";
import { runSetup } from "./setup.ts";
import { DESCRIBE, isMerged, openPullRequest, type PullRequest } from "./pull-request.ts";
import { reasonToKeep, removeTree, restoreTree, sizesOf, stampOf } from "./cleanup.ts";
import { filesIn, saveFiles } from "./files.ts";
import { createReviewTree, createWorktree, diffOf, git, mergedUpTo, moveReviewTree, ownFiles, partsFrom, summarize, type WorkSummary, type Worktree } from "./git.ts";

const STOP_GRACE_MS = 5000;
const MAX_TEXT = 100_000;
/** Covers the limits of a few hours. After a longer wait, the work may no longer be what you want. */
const MAX_WAIT_MS = 12 * 3_600_000;
const MAX_WAITS = 3;

/** Codex carries on while it asks and can miss the answer, so it asks in its last message instead. */
const HOW_TO_ASK = {
  cards: "If you need a decision that only the user can make, ask with your question tool. They may take a while to answer. Otherwise decide yourself.",
  text: "If you can't continue without an answer, don't use a question tool. Ask in your final message and stop.",
};

/** When to use them is up to the agent. */
const HELPERS = " Judge for yourself whether and where subagents help, and use them wherever they do. They work in this same folder.";

const HELPERS_DONE = "Your subagents were still working when you finished, and are done now. Take in what they did, finish and check the work, and commit it if this is work on a branch. Then give your whole final answer again.";

const PICTURES = " If the work changes what the user sees in an app or on a page, and you can run it here, take a screenshot of it before you change anything and one of the same view afterwards. Save them in a temporary folder outside the worktree, with names that start with before- and after-, and link to them that way.";

const brief = (branch: string, request: string, asks: keyof typeof HOW_TO_ASK, pictures: boolean) => `${request}

---
You are working unattended in your own git worktree, on the branch ${branch}. Do the work, run the relevant checks, and commit it on this branch with a brief Conventional Commits message. Don't push, switch branches or open a pull request: Cortana does that, and keeps the pull request's description up to date. ${HOW_TO_ASK[asks]}${HELPERS} Finish with a short summary of what changed and how you checked it. To send the user a picture or video, such as a screenshot, link to it with its full path in your final message, and it is attached there.${pictures ? PICTURES : ""}`;

/** One line after the request, as in the others, so that `requestIn` finds the request again. */
const planBrief = (request: string) => `${request}

---
You are working unattended, and this is only the planning. You can read files and run commands that change nothing. Anything else is refused, so don't try to build it yet. Look at what is there, then reply with a plan that the user can judge in Discord: what will change and where, the choices you made and why, what could go wrong, and how you will check it. Keep it short and plain, without tables. Put questions that only the user can answer at the end, each with your suggestion. The user may reply several times. Answer, and always end with the whole plan as it now stands. You are told when you have the go-ahead, and nothing else counts as one.`;

const APPROVED = `The user approved your plan, so you can change files now. Carry it out as you last agreed. If you have to do something important differently, say so in your summary.${HELPERS}`;

const UNPLANNED = "The user ended the planning, so you can change files now. Do what they ask here. Build your plan only if this asks for it.\n\n";

/** Whether it may only plan. */
const onlyPlans = ({ phase }: WorkerTask) => phase === "plan" || phase === "replan";

const personalBrief = (request: string, asks: keyof typeof HOW_TO_ASK) => `${request}

---
You are working unattended in the user's personal space, a plain folder for work that belongs to no project. Don't use git here. Give the answer itself in your final message, which is all the user sees. Only create files if the request needs them. Put them in a folder of their own with a clear name, and link to each one the user should get with its full path in your final message. It is attached there, up to 8 MB in all. Other tasks share this space, so leave files that aren't yours alone unless the request is about them. ${HOW_TO_ASK[asks]}${HELPERS}`;

const reviewBrief = (request: string, base: string, branch?: string | null) => `${request}

---
You are the reviewer, working unattended in a separate copy of the project.${branch ? ` It is at the tip of the branch ${branch}. See its changes with: git diff ${base} HEAD` : ""}
You can read files and run commands that change nothing. Anything else is refused, so don't try to fix things.
Look for real problems: wrong behaviour, missed cases, security, lost data, and work that doesn't do what was asked. Check each one against the code before you report it. List them most serious first, each with its file and line, what goes wrong and when, and a suggested fix. Leave out matters of taste. If you find nothing, say so plainly. Finish with what you couldn't check.`;

const reviewAgain = (request: string, base: string, { from, to }: { from: string; to: string }) => `${request}

---
This continues your earlier review, and you still can't change anything. ${
  from === to
    ? "The branch hasn't changed since."
    : `Your copy is now at the branch's latest commit. See what changed since your last look with: git diff ${from} HEAD
Everything on the branch: git diff ${base} HEAD`
}
Use what you already know, and read again only what changed or what it affects. Check whether your earlier points are dealt with, and look for new problems. Report only what is still wrong, most serious first, in the same way as before. If nothing is, say so plainly.`;

const STALE = "⚠️ I couldn't fetch the latest code, so this uses what this Mac already has, which may be older. To see why, run `git fetch` in the project.";

const REFUSED = "That was refused, because you can't change anything here. Carry on without it.";

const afterLimit = (message: string) => `Your plan's usage limit cut you off, and you can go on now. Check what is already done, then carry on from there and finish. This is the message you were working on:

${message}`;

const ASKED = "\n\nThis is what the user asked for:\n\n";

const takeOver = ({ handed_from: from, branch, base, planned }: WorkerTask, request: string) => `Another agent (${from}) began this work and can't go on, because its plan is used up. You take over in the same ${
  branch ? `worktree. See what it did with: git log -p ${base}..HEAD, and git status for what it hadn't committed` : "folder, which may have files that it made"
}. Check that work, then carry on from there and finish.${planned ? `\n\nThis is the latest plan that it gave the user:\n\n${planned}` : ""}${ASKED}${request}`;

/** What the user asked for, from a message that was cut off, without the notes that Cortana put around it. */
const requestIn = (message: string) =>
  message.replace(/^Another agent \([^]*?This is what the user asked for:\n\n/, "").replace(/\n\n---\nYou are working unattended[^\n]*/, "");

const COMMIT_REMINDER =
  "There are uncommitted changes. Commit the ones that belong to this task and remove anything temporary you created. Then repeat your short summary.";

const PICTURE_REMINDER =
  "You changed what the user sees, but your summary shows no picture of it. If you can run it here, take a screenshot of the result, save it in a temporary folder outside the worktree, and link to it with its full path. Add one from before your change if you have it. Don't change the project just for this, and don't commit the pictures. Then repeat your short summary with the links. If you can't take one, repeat the summary and say why in one sentence.";

/** Files that decide how something looks. */
const LOOKS = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|sass|less|storyboard|xib)$|View(?:Controller)?\.swift$/i;
const TESTS = /\.(?:test|spec)\.\w+$|(?:^|\/)(?:tests?|__tests__)\//i;

/** How an agent says what it is going to do, before it does it. */
const HEADS_UP = /(?:^|\n)\W*What I['’]ll do[ :*_]*\s*([^]+)/i;

interface Run {
  session?: AgentSession;
  /** Ends the project's setup command, while that runs. */
  setup?: AbortController;
  waiting: string[];
  /** Something urgent waits, so the agent's turn was cut short for it. */
  interrupted?: boolean;
  ending?: { state: FinalState; reason: string };
  /** The work is done, and only the pull request is left. Messages now wait for the next run. */
  finishing?: boolean;
  question?: { id: string; settle(answer: Answer, how: string): void };
  /** For how long the agent has shown no sign of life, and whether you were told. */
  quietMs: number;
  stuck?: boolean;
  /** What it was last seen doing. */
  step?: string;
}

interface RunnerOptions {
  config: WorkerConfig;
  store: WorkerStore;
  agents: Record<AgentId, AgentCommand>;
  check(id: AgentId): Promise<Readiness>;
  worktrees: string;
  personal: string;
  attachments: string;
  fetch?: Fetch;
  gh?: string;
  answerMs: number;
  /** Looks up when a plan's limit resets, if the agent didn't say. */
  usage(agent: PlanAgent): Promise<AgentUsage>;
  limits?: { everyMs: number; marginMs: number };
  emit(taskId: string, event: TaskEvent): void;
  /** Keeps this Mac awake for as long as it's needed. */
  awake?: { hold(wanted: Hold | undefined): void };
}

/** Runs tasks on this host. A task keeps its worktree and conversation, so a later message can continue it. */
export class Runner {
  readonly #options: RunnerOptions;
  readonly #runs = new Map<string, Run>();
  readonly #work = new Set<Promise<void>>();
  /** Tasks whose attachments are still arriving. */
  readonly #fetching = new Set<string>();
  /** The latest message of each task that waits for its attachments. */
  readonly #arriving = new Map<string, Promise<string>>();
  #creating: Promise<unknown> = Promise.resolve();
  readonly #waking: NodeJS.Timeout;
  /** Tasks whose worktree was just made or brought back, and has yet to be set up. */
  readonly #fresh = new Set<string>();
  /** The latest look at what can be removed. Only what you were shown is ever removed. */
  #surveyed: { id: string; found: Record<Leftover, string[]>; tasks: Map<string, number>; general: string; stamps: Map<string, string | undefined> } | undefined;
  /** Tasks, or the personal space, that can't start while something of theirs is removed. */
  readonly #cleaning = new Set<string>();
  #cleanup: Promise<unknown> = Promise.resolve();
  #closing = false;

  constructor(options: RunnerOptions) {
    this.#options = options;
    for (const task of options.store.inState("running")) {
      this.#finish(task.id, "interrupted", "The worker restarted while this was running.");
    }
    // What was still arriving when the worker stopped.
    for (const { id, taskId, text, files, urgent, first } of options.store.arrivals()) {
      if (first) this.#fetchFirst(taskId, files, id);
      else void this.message(taskId, text, files, urgent, id);
    }
    this.#startNext();
    // It looks at the clock often, because a Mac may sleep through one long timer.
    const everyMs = options.limits?.everyMs ?? 10_000;
    this.#waking = setInterval(() => {
      this.#wake();
      this.#watch(everyMs);
    }, everyMs);
    this.#wake();
  }

  start(request: TaskStart): void {
    const { store } = this.#options;
    if (store.get(request.taskId)) return; // Already have it: never do the same work twice.
    store.add({ ...request, id: request.taskId, wanted: request.branch }, request);
    if (!this.#has(request.project)) {
      return this.#finish(request.taskId, "failed", `This host has no project called "${request.project}".`);
    }
    if (!request.files?.length) return this.#queued(request.taskId);
    this.#fetchFirst(request.taskId, request.files, store.addArrival({ taskId: request.taskId, text: "", files: request.files, urgent: false, first: true }));
  }

  /** Gets the files that came with a task, which then can start. */
  #fetchFirst(taskId: string, files: FileLink[], arrival: number): void {
    const { store } = this.#options;
    this.#fetching.add(taskId);
    void this.#attach(taskId, "", files).then((text) => {
      this.#fetching.delete(taskId);
      if (this.#closing) return; // It is fetched again after the restart.
      store.removeArrival(arrival);
      if (store.get(taskId)?.state !== "queued") return;
      if (text) store.addPending(taskId, text);
      this.#queued(taskId);
    });
  }

  #has(project: string): boolean {
    return project === PERSONAL || Object.hasOwn(this.#options.config.projects, project);
  }

  /** Saves attachments, and adds where they are to the message. */
  async #attach(taskId: string, text: string, files: FileLink[]): Promise<string> {
    if (!files.length) return text;
    await this.#cleanup;
    const { attachments, emit, fetch } = this.#options;
    // Without the folder there are no files, but the words still matter.
    const { paths, failed } = await saveFiles(join(attachments, taskId), files, fetch).catch(() => ({ paths: [], failed: files.map(({ name }) => name) }));
    if (failed.length && !this.#closing) emit(taskId, { kind: "notice", text: `I couldn't fetch ${failed.join(", ")}, so the agent doesn't have it.` });
    const list = paths.length ? `The user attached these files. Open them:\n${paths.map((path) => `- ${path}`).join("\n")}` : "";
    return [text, list].filter(Boolean).join("\n\n");
  }

  /** `saved` is set for a message that was still arriving when the worker stopped. */
  async message(taskId: string, words: string, files: FileLink[] = [], urgent = false, saved?: number): Promise<void> {
    const { store, emit } = this.#options;
    const { follow } = store.get(taskId) ?? {};
    if (follow === undefined) return;
    if (follow) store.setFollowing(taskId, { ...(JSON.parse(follow) as Following), tries: 0, told: false }); // You are looking after it.
    let text = words;
    const earlier = this.#arriving.get(taskId);
    // Only wait for files, or behind a message that does, so that messages stay in order.
    if (files.length || earlier || saved !== undefined) {
      const arrival = saved ?? store.addArrival({ taskId, text: words, files, urgent, first: false });
      const arriving = Promise.resolve(earlier).then(() => this.#attach(taskId, words, files));
      this.#arriving.set(taskId, arriving);
      text = await arriving;
      if (this.#arriving.get(taskId) === arriving) this.#arriving.delete(taskId);
      if (this.#closing) return; // It is fetched again after the restart.
      store.removeArrival(arrival);
    }
    if (!text) return;
    const task = store.get(taskId)!;
    const run = this.#runs.get(taskId);
    if (run) {
      if (run.ending) return emit(taskId, { kind: "notice", text: "This task is stopping. Send that again once it has." });
      if (run.question) return run.question.settle({ text }, "Answered in your own words");
      if (!run.finishing && (await run.session?.steer(text))) {
        if (urgent) emit(taskId, { kind: "notice", text: `↪️ Passed on. The ${task.review ? "reviewer" : "agent"} sees it after its current step.`, quiet: true });
        return;
      }
      // The run may have finished while we asked. If so, this message starts the next one.
      if (this.#runs.get(taskId) !== run) return this.message(taskId, text, [], urgent);
      if (urgent && !run.finishing && !run.ending) {
        run.waiting.unshift(text);
        run.interrupted = true;
        run.session?.cancel().catch(() => {});
        return emit(taskId, { kind: "notice", text: `↪️ ${run.session ? "Interrupted the agent, so it takes this now." : "The agent gets this as soon as it starts."}`, quiet: true });
      }
      run.waiting.push(text);
      if (run.session && !run.session.canSteer) {
        emit(taskId, { kind: "notice", text: "This agent can't take messages while it works, so it gets yours next.", quiet: true });
      }
      return;
    }
    if (task.state === "queued") {
      if (urgent) {
        store.enqueueFirst(taskId, text);
        return emit(taskId, { kind: "notice", text: "↪️ Added, and moved to the front of the queue.", quiet: true });
      }
      store.addPending(taskId, text);
      return emit(taskId, { kind: "notice", text: "Added. The agent gets it when this task starts.", quiet: true });
    }
    if (task.state === "waiting") {
      store.addPending(taskId, text);
      return emit(taskId, { kind: "notice", text: "Added. The agent gets it when this task goes on.", quiet: true });
    }
    if (!task.path && !this.#has(task.project)) {
      return emit(taskId, { kind: "notice", text: `This host has no project called "${task.project}".` });
    }
    if (urgent) store.enqueueFirst(taskId, text);
    else store.enqueue(taskId, text);
    this.#queued(taskId);
  }

  /** Sends the agent back to finished work because of its pull request. False if the task is at work, or you have other plans for it. */
  followUp(taskId: string, text: string, notice: string): boolean {
    const { store, emit } = this.#options;
    const task = store.get(taskId);
    if (this.#closing || task?.state !== "done" || onlyPlans(task) || task.next_mode === "plan") return false;
    if (this.#runs.has(taskId) || this.#arriving.has(taskId) || this.#cleaning.has(taskId)) return false;
    emit(taskId, { kind: "notice", text: notice, quiet: true });
    store.enqueue(taskId, text);
    this.#queued(taskId);
    return true;
  }

  /** Your go-ahead for a plan. Only this lets its agent change anything. */
  build(taskId: string, text: string): void {
    const { store, emit } = this.#options;
    const task = store.get(taskId);
    if (!task) return;
    const notice = (text: string) => emit(taskId, { kind: "notice", text });
    if (!onlyPlans(task)) return notice("There's no plan here that waits for a go-ahead.");
    if (this.#runs.has(taskId) || isActive(task.state) || !task.planned) return notice("The plan isn't ready yet. Give the go-ahead once you've seen it.");
    store.approve(taskId);
    store.enqueue(taskId, text.trim() || undefined);
    this.#queued(taskId);
  }

  /** Changes how hard the agent thinks. Each run applies this when it opens the session, so a running one keeps what it has. */
  setReasoning(taskId: string, level: Reasoning): void {
    const { store, emit } = this.#options;
    const task = store.get(taskId);
    if (!task) return;
    store.setReasoning(taskId, level);
    const when = this.#runs.has(taskId)
      ? "The agent finishes its current work as it is, and uses this for what you send after that."
      : task.state === "queued"
        ? "The agent uses it when this task starts."
        : task.state === "waiting"
          ? "The agent uses it when this task goes on."
          : "The agent uses it from your next message on.";
    emit(taskId, { kind: "notice", text: `🧠 Reasoning is set to ${level}. ${when}`, quiet: true });
  }

  /** Switches between planning and building. A running agent keeps its mode, since its limits are set when its session opens. */
  setMode(taskId: string, mode: TaskMode): void {
    const { store, emit } = this.#options;
    const task = store.get(taskId);
    if (!task) return;
    const notice = (text: string) => emit(taskId, { kind: "notice", text, quiet: true });
    const plan = mode === "plan";
    if (plan && !REVIEW_MODELS.some((name) => name === task.model)) return notice(`${task.model} can't be kept from changing files, so it has no plan mode.`);
    const current: TaskMode = onlyPlans(task) ? "plan" : "agent";
    if (mode === (task.next_mode ?? current)) return notice(`This task is already in ${mode} mode.`);
    store.setNextMode(taskId, mode === current ? null : mode);
    const name = plan ? "📝 Plan mode is on" : "🛠️ Agent mode is on";
    const then = plan ? "the agent only plans, and changes nothing until you say so" : "the agent can change files";
    if (mode === current) return notice(`${name}, as before.`);
    if (this.#runs.has(taskId)) {
      return notice(`${name} once the agent has finished its current work.${plan ? " Until then it can still change files. To end that now, write \"stop\"." : ""} For what you send after that, ${then}.`);
    }
    const when = task.state === "queued" ? "When this task starts" : task.state === "waiting" ? "When this task goes on" : "From your next message on";
    notice(`${name}. ${when}, ${then}.`);
  }

  /** Goes on with a task that a limit stopped, because you don't want to wait or think it can work again. */
  retry(taskId: string): void {
    const { store } = this.#options;
    const task = store.get(taskId);
    if (!task || !this.#limitStopped(task)) return;
    store.clearWaits(taskId);
    store.enqueue(taskId);
    this.#queued(taskId);
  }

  /** Lets another model go on with a task that a limit stopped. */
  handOver(taskId: string, model: ModelName): void {
    const { store, emit } = this.#options;
    const task = store.get(taskId);
    if (!task || task.review || !this.#limitStopped(task)) return;
    store.handOver(taskId, model);
    emit(taskId, { kind: "notice", text: `🔁 ${model} takes over from ${task.model}, with the work so far.`, quiet: true });
    this.retry(taskId);
  }

  #limitStopped({ id, state, cut_off }: WorkerTask): boolean {
    return !this.#runs.has(id) && (state === "waiting" || (state === "failed" && !!cut_off));
  }

  /** Queues the tasks whose plan should have a new limit by now. */
  #wake(): void {
    const { store, emit } = this.#options;
    for (const task of store.inState("waiting")) {
      if (this.#closing || task.resume_at! > Date.now()) continue;
      store.enqueue(task.id);
      emit(task.id, { kind: "notice", text: "▶️ The limit should have reset, so this goes on.", quiet: true });
      this.#queued(task.id);
    }
  }

  /**
   * Says once when an agent has gone quiet. It isn't stopped, because a long command looks the same.
   * This counts the looks and not the time between them, so that a Mac that slept doesn't raise an alarm.
   */
  #watch(everyMs: number): void {
    const { config, emit } = this.#options;
    for (const [taskId, run] of this.#runs) {
      if (!run.session || run.question || run.ending || run.stuck) continue;
      run.quietMs += everyMs;
      if (run.quietMs < config.quietMinutes * 60_000) continue;
      run.stuck = true;
      const last = run.step ? ` The last thing I saw: ${run.step}` : "";
      emit(taskId, {
        kind: "notice",
        text: `🐌 No sign of life for ${config.quietMinutes} minute${config.quietMinutes === 1 ? "" : "s"}. It may be stuck, or busy with something long.${last}`,
        stuck: true,
      });
    }
  }

  #alive(taskId: string, run: Run): void {
    run.quietMs = 0;
    if (!run.stuck) return;
    run.stuck = false;
    this.#options.emit(taskId, { kind: "notice", text: "It is working again", quiet: true, stuck: false });
  }

  /** Looks for what finished tasks left behind. Changes nothing. */
  async survey(id: string): Promise<Survey> {
    const { store, personal, attachments } = this.#options;
    const all = store.all();
    const done = all.filter((task) => !isActive(task.state) && !this.#arriving.has(task.id));
    const trees: WorkerTask[] = [];
    const staying: WorkerTask[] = [];
    const kept: Survey["kept"] = [];
    for (const task of done) {
      if (task.project === PERSONAL || !task.path || !existsSync(task.path)) continue;
      const why = await reasonToKeep({ ...task, path: task.path });
      if (why) kept.push({ name: task.id, why });
      (why ? staying : trees).push(task);
    }
    const files = done.filter((task) => existsSync(join(attachments, task.id)));
    const busy = all.some((task) => task.project === PERSONAL && isActive(task.state));
    const general = await readdir(personal).catch(() => []);
    if (busy && general.length) kept.push({ name: PERSONAL, why: "is in use by a task" });
    const found = { trees: trees.map((task) => task.id), files: files.map((task) => task.id), general: busy ? [] : general };
    const stamps = new Map<string, string | undefined>();
    for (const path of [...found.files.map((name) => join(attachments, name)), ...found.general.map((name) => join(personal, name))]) stamps.set(path, await stampOf(path));
    this.#surveyed = { id, found, tasks: new Map(all.map((task) => [task.id, task.seq])), general: generalWork(all), stamps };
    const [treeSizes, fileSizes, generalSizes] = await Promise.all([
      sizesOf([...trees, ...staying].map((task) => task.path!)),
      sizesOf(files.map((task) => join(attachments, task.id))),
      sizesOf(found.general.map((name) => join(personal, name))),
    ]);
    const treeBytes = (task: WorkerTask) => treeSizes.get(task.path!) ?? 0;
    const fileBytes = (task: WorkerTask) => fileSizes.get(join(attachments, task.id)) ?? 0;
    const sum = (sizes: Iterable<number>) => [...sizes].reduce((total, size) => total + size, 0);
    const [withTree, withFiles] = [new Set([...trees, ...staying]), new Set(files)];
    const about = done
      .filter((task) => withTree.has(task) || withFiles.has(task))
      .map((task) => ({
        id: task.id,
        project: task.project,
        ...(task.branch ? { branch: task.branch } : {}),
        ...(withTree.has(task) ? { treeBytes: treeBytes(task) } : {}),
        ...(withFiles.has(task) ? { fileBytes: fileBytes(task) } : {}),
      }));
    return {
      trees: { names: found.trees, bytes: sum(trees.map(treeBytes)) },
      files: { names: found.files, bytes: sum(files.map(fileBytes)) },
      general: { names: found.general, bytes: sum(generalSizes.values()) },
      kept,
      about,
    };
  }

  /** Removes what you picked from a survey, after checking each thing again. */
  clean(survey: string, picked: Picked): Promise<Cleaned> {
    const cleaning = this.#cleanup.then(() => this.#clean(survey, picked));
    this.#cleanup = cleaning.catch(() => {});
    return cleaning;
  }

  async #clean(survey: string, picked: Picked): Promise<Cleaned> {
    const { store, personal, attachments } = this.#options;
    const known = this.#surveyed;
    const result: Cleaned = { removed: { trees: 0, files: 0, general: 0 }, kept: [] };
    const attempt = async (what: Leftover, name: string, lock: string, work: () => Promise<string | undefined>) => {
      this.#cleaning.add(lock);
      try {
        const why = this.#closing ? "wasn't reached before this Mac's worker stopped" : await work();
        if (why) result.kept.push({ name, why });
        else result.removed[what]++;
      } catch {
        result.kept.push({ name, why: "couldn't be removed" });
      } finally {
        this.#cleaning.delete(lock);
      }
    };
    /** Nothing brings these back, so you may only lose what you were shown. */
    const removeSame = async (path: string): Promise<string | undefined> => {
      const stamp = await stampOf(path);
      if (!stamp || stamp !== known!.stamps.get(path)) return "may have changed since you looked";
      await rm(path, { recursive: true });
      return undefined;
    };
    const chosen = (["trees", "files", "general"] as const).flatMap((what) => {
      const wanted = new Set(picked[what]);
      return known?.id === survey ? known.found[what].filter((name) => wanted.has(name)).map((name) => ({ what, name })) : [];
    });
    for (const { what, name } of chosen) {
      if (what === "general") {
        await attempt(what, name, PERSONAL, async () => {
          if (generalWork(store.all()) !== known!.general) return "may have changed since you looked";
          return removeSame(join(personal, name));
        });
        continue;
      }
      await attempt(what, name, name, async () => {
        const task = store.get(name)!;
        if (isActive(task.state) || this.#runs.has(name) || this.#arriving.has(name) || task.seq !== known!.tasks.get(name)) return "was used since you looked";
        if (what === "files") return removeSame(join(attachments, name));
        const why = await reasonToKeep({ ...task, path: task.path! });
        if (!why) store.setRemovedAt(name, await removeTree(task.path!));
        return why;
      });
    }
    if (known?.id !== survey) result.kept.push({ name: "everything", why: "may have changed since you looked. Use /cleanup again" });
    this.#startNext(); // What had to wait for this.
    return result;
  }

  /** Deletes the sessions and worktrees of tasks whose thread you deleted, and says what had to stay. Doing it again is harmless. */
  discard(taskIds: string[]): Promise<Discarded> {
    const discarding = this.#cleanup.then(() => this.#discard(taskIds));
    this.#cleanup = discarding.catch(() => {});
    return discarding;
  }

  async #discard(taskIds: string[]): Promise<Discarded> {
    const { store, config, agents, worktrees } = this.#options;
    const kept: Discarded = [];
    await mkdir(worktrees, { recursive: true });
    for (const id of taskIds) {
      const task = store.get(id);
      if (!task) continue;
      // The hub keeps what it asked for until it gets an answer, so it asks again.
      if (this.#closing) throw new Error("the worker is stopping");
      if (isActive(task.state) || this.#runs.has(id) || this.#arriving.has(id)) {
        kept.push({ name: id, why: "is in use" });
        continue;
      }
      this.#cleaning.add(id);
      store.setFollowing(id, null);
      try {
        for (const { model, session } of store.sessions(id)) {
          const { agent } = profileFor(model, config.opencodeModel);
          // Not in the worktree, so that the agent loads nothing of the project.
          const problem = await removeSession(agents[agent], session, worktrees);
          if (problem) kept.push({ name: id, why: `still has its ${agent} session ${session}: ${problem}` });
          else store.forgetSession(id, session);
        }
        const why = await this.#discardTree(task);
        if (why) kept.push({ name: id, why: `still has its worktree, which ${why}` });
      } finally {
        this.#cleaning.delete(id);
      }
    }
    this.#startNext(); // What had to wait for this.
    return kept;
  }

  /** The branch stays, so only what is on no branch keeps a worktree. */
  async #discardTree({ id, project, path, base }: WorkerTask): Promise<string | undefined> {
    if (project === PERSONAL || !path || !existsSync(path)) return undefined; // Other tasks share the personal space.
    const why = await reasonToKeep({ path, branch: null, base });
    if (why) return why;
    try {
      this.#options.store.setRemovedAt(id, await removeTree(path));
      return undefined;
    } catch {
      return "couldn't be removed";
    }
  }

  answer({ taskId, questionId: id, option, text }: AnswerMessage): void {
    const { question } = this.#runs.get(taskId) ?? {};
    if (question?.id !== id) {
      if (this.#options.store.get(taskId)) this.#options.emit(taskId, { kind: "answered", id, text: "That question was already closed" });
    } else if (option !== undefined) question.settle({ option }, "Answered");
    else if (text !== undefined) question.settle({ text }, "Answered in your own words");
    else question.settle(undefined, "Dismissed");
  }

  /** Puts a question to you and waits. */
  #ask(taskId: string, run: Run, question: Question): Promise<Answer> {
    if (run.ending) return Promise.resolve(undefined);
    const { emit, answerMs } = this.#options;
    const id = randomBytes(6).toString("hex");
    return new Promise((resolve) => {
      const settle = (answer: Answer, how: string) => {
        clearTimeout(timer);
        delete run.question;
        run.quietMs = 0; // It only had nothing to do.
        this.#keepAwake();
        emit(taskId, { kind: "answered", id, text: how });
        resolve(answer);
      };
      const timer = setTimeout(() => settle(undefined, "Nobody answered, so the agent went on without"), answerMs);
      run.question = { id, settle };
      this.#keepAwake();
      const options = question.options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
      emit(taskId, { kind: "question", id, text: question.text, options, several: question.several });
    });
  }

  stop(taskId: string): void {
    const ending = { state: "stopped", reason: "Stopped at your request." } as const;
    if (this.#runs.has(taskId)) return this.#end(taskId, ending);
    const { store } = this.#options;
    const state = store.get(taskId)?.state;
    if (state !== "queued" && state !== "waiting") return;
    store.clearPending(taskId);
    store.setCutOff(taskId, null);
    this.#finish(taskId, ending.state, state === "waiting" ? "Stopped while it waited." : "Stopped before it started.");
  }

  /** Ends running tasks, for a clean shutdown. Queued ones stay queued for next time. */
  async close(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#waking);
    for (const id of this.#runs.keys()) {
      this.#end(id, { state: "interrupted", reason: "The worker shut down while this was running." });
    }
    await Promise.all([...this.#work, this.#cleanup]);
  }

  #end(taskId: string, ending: NonNullable<Run["ending"]>): void {
    const run = this.#runs.get(taskId);
    if (!run || run.ending) return;
    run.ending = ending;
    run.question?.settle(undefined, "No longer needed");
    run.setup?.abort();
    const { session } = run;
    if (!session) return; // Still starting: the run checks `ending` once the session opens.
    session.cancel().catch(() => {});
    setTimeout(() => void session.close(), STOP_GRACE_MS).unref();
  }

  /** Starts a newly queued task if there is room, and otherwise says how long the queue is. */
  #queued(taskId: string): void {
    this.#startNext();
    if (this.#runs.has(taskId)) return;
    const place = this.#options.store.inState("queued").findIndex((task) => task.id === taskId);
    this.#options.emit(taskId, { kind: "queued", ahead: this.#runs.size + place });
  }

  /** Fills free places from the front of the queue. */
  #startNext(): void {
    const { store, config } = this.#options;
    for (const task of store.inState("queued")) {
      if (this.#closing || this.#runs.size >= config.maxTasks) return;
      if (this.#fetching.has(task.id) || this.#cleaning.has(task.id) || this.#cleaning.has(task.project)) continue;
      const run: Run = { waiting: [], quietMs: 0 };
      this.#runs.set(task.id, run);
      store.setState(task.id, "running");
      this.#keepAwake();
      const work = this.#execute(task.id, run).finally(() => {
        this.#work.delete(work);
        this.#startNext();
        this.#keepAwake();
      });
      this.#work.add(work);
    }
  }

  /** A laptop on battery may sleep while the only thing left is to wait for you. */
  #keepAwake(): void {
    const runs = [...this.#runs.values()];
    this.#options.awake?.hold(runs.some((run) => !run.question) ? "always" : runs.length ? "plugged in" : undefined);
  }

  /** Makes the worktree, or the personal space, if this is the first run, and returns what to tell the agent. */
  async #prepare(task: WorkerTask, asks: keyof typeof HOW_TO_ASK): Promise<string> {
    const { store, config, worktrees, personal } = this.#options;
    const review = reviewOf(task);
    let { branch, base } = task;
    const again = !!task.path && !!task.session_id;
    const toBuild = (request: string) => (branch ? brief(branch, request, asks, this.#wantsPictures(task)) : personalBrief(request, asks));
    // The branch being reviewed: another task's, or one that was named.
    const target = review && (review.task ? store.get(review.task)?.branch : review.branch);
    const reviewed = target ? { branch: target, own: !!review?.task } : undefined;
    if (review?.task && !reviewed) throw new Error("This Mac doesn't have the work to review.");
    if (task.project === PERSONAL) {
      if (review) throw new Error("The personal space has no branches to review.");
      await mkdir(personal, { recursive: true, mode: 0o700 });
      store.setWorktree(task.id, { path: personal, branch: null, base: null });
    } else if (!task.path) {
      const project = Object.hasOwn(config.projects, task.project) && config.projects[task.project];
      if (!project) throw new Error(`This host has no project called "${task.project}".`);
      // One at a time, so two tasks can't pick the same branch name.
      const path = join(worktrees, task.project, task.id);
      const on = task.follows ? store.get(task.follows) : undefined;
      if (task.follows && !on?.branch) throw new Error("This Mac doesn't have the work this builds on.");
      const { url } = on?.pr ? (JSON.parse(on.pr) as PullRequest) : {};
      const below = on?.branch && !(url && (await isMerged(project.path, url, this.#options.gh))) ? on.branch : undefined;
      const author = review?.task ? store.get(review.task) : undefined;
      const creating = this.#creating.then(async () => {
        if (!review) return createWorktree(project.path, path, task.wanted, project.base, below);
        const copy = await createReviewTree(project.path, path, reviewed, project.base);
        // Work that builds on other work is judged by its own changes.
        return { ...copy, base: author?.stands_on ? author.base! : copy.base, branch: null, stacked: false };
      });
      this.#creating = creating.catch(() => {});
      const tree = await creating;
      store.setWorktree(task.id, tree);
      if (tree.stacked) store.setStandsOn(task.id, below!);
      ({ branch, base } = tree);
      this.#fresh.add(task.id);
      if (tree.stale) this.#options.emit(task.id, { kind: "notice", text: STALE });
    }
    if (task.path && task.project !== PERSONAL && !existsSync(task.path)) {
      const project = Object.hasOwn(config.projects, task.project) && config.projects[task.project];
      if (!project) throw new Error(`This host has no project called "${task.project}".`);
      const restoring = this.#creating.then(() => restoreTree(project.path, task.path!, branch, task.removed_at ?? base));
      this.#creating = restoring.catch(() => {});
      await restoring;
      this.#fresh.add(task.id);
    }
    const { pending } = store.get(task.id)!;
    store.clearPending(task.id);
    /** Tells the session that you switched its mode, if it doesn't know yet. */
    const switched = (request: string) => {
      if (task.phase === "replan") return planBrief(request);
      if (task.phase !== "unplan") return undefined;
      return toBuild(UNPLANNED + request);
    };
    if (task.handed_from) {
      const last = requestIn(task.cut_off ?? "");
      const request = last.includes(task.prompt) ? last : [task.prompt, last && `The user's latest message was:\n\n${last}`].filter(Boolean).join("\n\n");
      const all = takeOver(task, [request, pending].filter(Boolean).join("\n\n"));
      if (onlyPlans(task)) return planBrief(all);
      return toBuild(all);
    }
    // A review that was cut off goes on with the same copy, rather than looking again at what changed.
    if (task.cut_off && task.session_id) {
      store.setCutOff(task.id, null);
      const all = [afterLimit(task.cut_off), pending].filter(Boolean).join("\n\n");
      return switched(all) ?? all;
    }
    if (again && reviewed) {
      const moved = await moveReviewTree(task.path!, reviewed);
      if (moved.stale) this.#options.emit(task.id, { kind: "notice", text: STALE });
      return reviewAgain(pending ?? "Continue.", base!, moved);
    }
    if (task.phase === "build") {
      const all = [APPROVED, pending && `The user added:\n\n${pending}`].filter(Boolean).join("\n\n");
      return toBuild(all);
    }
    if (task.session_id) return switched(pending ?? "Continue.") ?? pending ?? "Continue.";
    const request = pending ? `${task.prompt}\n\n${pending}` : task.prompt;
    if (review) return reviewBrief(request, base!, reviewed?.branch);
    if (task.phase === "plan") return planBrief(request);
    return toBuild(request);
  }

  #wantsPictures({ project }: WorkerTask): boolean {
    const { projects } = this.#options.config;
    return Object.hasOwn(projects, project) && projects[project]!.screenshots !== false;
  }

  /** Whether this run changed how something looks, and the answer shows no picture of it. */
  async #lacksPictures(task: WorkerTask, since: string, answer: string): Promise<boolean> {
    if (!(await ownFiles(worktreeOf(task), since, task.stands_on)).some((file) => LOOKS.test(file) && !TESTS.test(file))) return false;
    const { files, tooLarge } = await filesIn(answer, task.path!, false);
    return !files.length && !tooLarge.length;
  }

  async #execute(taskId: string, run: Run): Promise<void> {
    const { store, config, agents, check, emit } = this.#options;
    const began = Date.now();
    store.switchMode(taskId);
    const starting = store.get(taskId)!;
    const { model: wanted, review: reviewing } = starting;
    const planning = onlyPlans(starting);
    const readOnly = reviewing !== null || planning;
    let told = planning;
    const profile = profileFor(wanted, config.opencodeModel);
    const minutes = config.taskMinutes;
    // The clock stands still while the agent waits for you.
    const clock = new Clock(minutes * 60_000, () =>
      this.#end(taskId, { state: "failed", reason: `Reached the ${minutes} minute limit. Reply here to continue.` }),
    );
    let asking: Promise<unknown> = Promise.resolve();
    const ask = (question: Question) => {
      const answer = asking.then(async () => {
        clock.pause();
        return this.#ask(taskId, run, question).finally(() => clock.start());
      });
      asking = answer;
      return answer;
    };
    const asks = profile.agent === "codex" ? "text" : "cards";
    let text = "";
    let failure: string | undefined;
    let summary: string | undefined;
    let pr: Awaited<ReturnType<typeof openPullRequest>> | undefined;
    let limit: UsedUp | undefined;
    /** What the agent is working on, in case its plan's limit cuts it off. */
    let current: string | undefined;
    try {
      const { mode } = readOnly ? reviewProfileFor(wanted) : profile;
      const { cut_off, pending, handed_from } = store.get(taskId)!;
      const cutOff = handed_from ? null : cut_off;
      let first = await this.#prepare(store.get(taskId)!, asks);
      const task = store.get(taskId)!;
      emit(taskId, { kind: "running", planning, ...(task.branch ? { branch: task.branch } : {}) });
      if (!run.ending) first += await this.#setUp(task, run);
      if (!run.ending) {
        const steps = new Steps(task.path!);
        let speaking: string | null | undefined;
        run.session = await AgentSession.open({
          agent: agents[profile.agent],
          cwd: task.path!,
          settings: { model: profile.model, thought_level: task.reasoning, mode },
          readOnly,
          ask: asks === "cards" && !readOnly ? ask : undefined,
          resumeId: task.session_id ?? undefined,
          helpers: true,
          onUpdate: (update, helper) => {
            this.#alive(taskId, run);
            if (helper) {
              // What they say is for the agent, and not part of its answer.
              const step = steps.read(update);
              if (!step) return;
              run.step = `🧩 ${helper.title?.replace(/\s+/g, " ").trim() || "Subagent"}: ${step}`;
              return emit(taskId, { kind: "activity", text: run.step });
            }
            const headsUp = told || update.sessionUpdate !== "tool_call" ? undefined : HEADS_UP.exec(text)?.[1]?.trim();
            if (headsUp) {
              told = true;
              emit(taskId, { kind: "notice", text: `📝 **What I'll do**\n${clip(headsUp, 1500)}`, quiet: true });
            }
            // While subagents work, it can say several things without a step of its own in between.
            if (update.sessionUpdate === "agent_message_chunk") {
              if (text && update.messageId && update.messageId !== speaking) text += "\n\n";
              speaking = update.messageId;
            }
            text = nextText(text, update);
            const step = steps.read(update);
            if (!step) return;
            run.step = step;
            emit(taskId, { kind: "activity", text: step });
          },
        });
        store.setSession(taskId, run.session.id);
        const { model = task.model, thought_level: reasoning = "default" } = run.session.applied;
        emit(taskId, { kind: "settings", model, reasoning });
        if (reasoning !== task.reasoning && task.reasoning !== "medium") {
          emit(taskId, { kind: "notice", text: `${model} has no ${task.reasoning} reasoning, so it is using ${reasoning}.`, quiet: true });
        }
      }
      let reminded = false;
      // Only what this run changes counts, so that a later question isn't met with a request for pictures.
      let since = !planning && task.branch && this.#wantsPictures(task) ? await git(task.path!, "rev-parse", `refs/heads/${task.branch}`) : undefined;
      for (let next: string | undefined = first; next !== undefined && !run.ending; ) {
        text = "";
        // Without the note about the limit, or it would grow each time.
        current = next === first && cutOff ? [cutOff, pending].filter(Boolean).join("\n\n") : next;
        // It came before this turn began, when there was nothing to interrupt.
        if (run.interrupted) {
          const urgent = run.waiting.splice(0);
          next = [next, ...urgent].join("\n\n");
          current = [current, ...urgent].join("\n\n");
          run.interrupted = false;
        }
        const { refusals } = run.session!;
        const reason = await run.session!.prompt(next);
        if (reason === "cancelled" && !run.ending && run.interrupted) {
          run.interrupted = false;
          next = run.waiting.splice(0).join("\n\n");
          continue;
        }
        // Codex ends its turn when it is refused something. The review itself can go on.
        if (reason === "cancelled" && !run.ending && run.session!.refusals > refusals && run.session!.refusals < 4) {
          next = [REFUSED, ...run.waiting.splice(0)].join("\n\n");
          continue;
        }
        if (reason !== "end_turn" && !run.ending) failure = `The agent stopped early (${reason}).`;
        next = run.waiting.shift();
        const { helpersRunning: helpers } = run.session!;
        if (next === undefined && !failure && !run.ending && helpers) {
          emit(taskId, { kind: "activity", text: `🧩 Waiting for ${helpers} subagent${helpers === 1 ? "" : "s"}` });
          await run.session!.helpersDone();
          if (run.ending) break;
          next = run.waiting.shift() ?? HELPERS_DONE;
        }
        if (next === undefined && !failure && !reminded && !planning && task.branch && (await summarize(worktreeOf(task))).uncommitted > 0) {
          reminded = true;
          next = run.waiting.shift() ?? COMMIT_REMINDER;
        }
        if (next === undefined && !failure && !run.ending && since && (await this.#lacksPictures(task, since, text))) {
          since = undefined;
          next = run.waiting.shift() ?? PICTURE_REMINDER;
        }
      }
      if (planning && !failure && !run.ending) store.setPlan(taskId, text.trim());
      if (task.stands_on && !planning) store.setBase(taskId, await partsFrom(worktreeOf(task), task.stands_on));
      const { base: into } = JSON.parse(store.get(taskId)!.follow ?? "{}") as Partial<Following>;
      if (into && !task.stands_on && !planning && task.branch) store.setBase(taskId, await mergedUpTo(worktreeOf(task), into));
      if (!failure && !run.ending && !planning && task.branch) {
        run.finishing = true;
        summary = text.trim();
        pr = await this.#pullRequest(store.get(taskId)!, run, async () => {
          text = "";
          await run.session!.prompt(DESCRIBE);
          return text;
        });
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : JSON.stringify(error);
      limit = current === undefined || run.ending ? undefined : usedUp(error);
      if (limit) limit.resets ??= await this.#resetOf(profile.agent);
      const state = run.ending || limit ? undefined : await check(profile.agent);
      if (state && !state.ready) failure = `${profile.agent} is ${state.detail}`;
    } finally {
      clock.pause();
      await run.session?.close();
    }
    const task = store.get(taskId)!;
    const tree = task.path && task.branch && !planning ? worktreeOf(task) : undefined;
    const work = tree && (await summarize(tree).catch(() => undefined));
    const diff = tree && work?.commits ? await diffOf(tree) : undefined;
    const { url, note } = pr ?? {};
    if (url) {
      store.setPullRequest(taskId, { url, body: pr!.body });
      const { projects } = this.#options.config;
      if (!task.follow && Object.hasOwn(projects, task.project) && projects[task.project]!.follow) store.setFollowing(taskId, { since: began, seen: [], tries: 0 });
    }
    const outcome = { ...work, diff, planned: planning, ...(pr ? { pr: { ...(url ? { url } : {}), ...(note ? { note } : {}) } } : {}) };
    if (limit && !run.ending) {
      store.setCutOff(taskId, current!);
      for (const message of run.waiting.splice(0)) store.addPending(taskId, message);
      this.#limited(task, profile.agent, limit, outcome);
    } else if (run.ending) this.#finish(taskId, run.ending.state, run.ending.reason, outcome);
    else if (failure) this.#finish(taskId, "failed", failure, outcome);
    else {
      const answer = summary || text.trim() || "Finished without a summary.";
      this.#finish(taskId, "done", answer, { ...outcome, attached: await this.#attached(task, answer) });
    }

    // Only now, so a message that arrives during the summary can't start a second run beside this one.
    this.#runs.delete(taskId);
    if (!run.waiting.length) return;
    if (run.ending || failure) emit(taskId, { kind: "notice", text: "Your last message wasn't delivered. Send it again to continue." });
    else await this.message(taskId, run.waiting.join("\n\n"));
  }

  /** The files that an answer links to, which you couldn't open from Discord. */
  async #attached(task: WorkerTask, answer: string): Promise<Outcome["attached"]> {
    const { files, tooLarge } = await filesIn(answer, task.path!, task.project === PERSONAL);
    if (tooLarge.length) {
      this.#options.emit(task.id, { kind: "notice", text: `⚠️ I couldn't attach ${tooLarge.join(", ")}, because I can send 8 files and 8 MB at once. Everything is still on this Mac.` });
    }
    return files;
  }

  /** Runs the project's setup command in a new worktree, and returns what to tell the agent about it. */
  async #setUp(task: WorkerTask, run: Run): Promise<string> {
    const { config, emit } = this.#options;
    const command = Object.hasOwn(config.projects, task.project) ? config.projects[task.project]!.setup : undefined;
    if (onlyPlans(task)) return ""; // It is set up once there is something to build.
    // A worktree is only set up again if it was removed in between, or if that never got as far as a session.
    const fresh = this.#fresh.delete(task.id) || ((task.phase === "build" || task.phase === "unplan") && !task.built) || (!task.session_id && !task.handed_from);
    if (!command || !task.branch || !fresh) return ""; // Reviews only look, so they have no branch.
    emit(task.id, { kind: "activity", text: `🔧 Setting up: \`${command.replaceAll("`", "'")}\`` });
    run.setup = new AbortController();
    const problem = await runSetup(command, task.path!, run.setup.signal);
    delete run.setup;
    if (run.ending) return "";
    const about = `The project's setup command, \`${command}\`,`;
    if (!problem) return `\n\n${about} has already run here. If it changed files that git tracks, only commit those that belong to this task.`;
    emit(task.id, { kind: "notice", text: `⚠️ ${about} ${problem.reason}, so the agent starts without it.${problem.output ? `\n\`\`\`\n${problem.output.replaceAll("```", "'''")}\n\`\`\`` : ""}` });
    return `\n\n${about} ${problem.reason}, so dependencies may be missing. The end of its output:\n${problem.output}`;
  }

  async #resetOf(agent: AgentId): Promise<number | undefined> {
    const known = PLAN_AGENTS.find((id) => id === agent);
    return known && resetOf(await this.#options.usage(known));
  }

  /** Waits for the plan's next limit, unless that takes too long or keeps happening. */
  #limited(task: WorkerTask, agent: AgentId, { resets }: UsedUp, outcome: Partial<Outcome>): void {
    const { store, emit, limits } = this.#options;
    const until = resets && Math.max(resets, Date.now()) + (limits?.marginMs ?? 60_000);
    if (until && until - Date.now() <= MAX_WAIT_MS && task.waits < MAX_WAITS) {
      store.wait(task.id, until);
      return emit(task.id, { kind: "waiting", agent, until });
    }
    const when = resets ? `It resets <t:${Math.round(resets / 1000)}:f>.` : "I can't tell when it resets.";
    const again = task.waits >= MAX_WAITS ? ` I already waited ${MAX_WAITS} times in a row, so I stopped trying.` : "";
    this.#finish(task.id, "failed", `The plan limit of ${agent} is used up. ${when}${again}`, { ...outcome, limited: true });
  }

  /** Undefined when there is nothing to publish, or the project has this turned off. */
  async #pullRequest(task: WorkerTask, run: Run, describe: () => Promise<string>): Promise<Awaited<ReturnType<typeof openPullRequest>> | undefined> {
    const { config, emit, gh } = this.#options;
    const project = Object.hasOwn(config.projects, task.project) ? config.projects[task.project] : undefined;
    const tree = worktreeOf(task);
    const below = task.stands_on && task.follows ? this.#options.store.get(task.follows) : undefined;
    if (!project || project.pullRequests === false || !(await summarize(tree)).commits) return undefined;
    emit(task.id, { kind: "activity", text: "🔀 Preparing the draft pull request" });
    return openPullRequest({
      tree,
      base: project.base,
      on: task.stands_on ? { branch: task.stands_on, pr: below?.pr ? (JSON.parse(below.pr) as PullRequest).url : undefined } : undefined,
      earlier: task.pr ? (JSON.parse(task.pr) as PullRequest) : undefined,
      // Without a description the first commit still names it.
      describe: () => describe().catch(() => ""),
      cancelled: () => !!run.ending,
      ...(gh ? { gh } : {}),
    });
  }

  #finish(taskId: string, state: FinalState, text: string, work: Partial<Outcome> = {}): void {
    const { store, emit } = this.#options;
    store.setState(taskId, state);
    store.clearWaits(taskId);
    const branch = store.get(taskId)?.branch ?? undefined;
    emit(taskId, { kind: "finished", state, text: text.slice(0, MAX_TEXT), branch, commits: 0, files: [], attached: [], uncommitted: 0, limited: false, planned: false, ...work });
  }
}

/** Changes whenever a task in the personal space does anything. */
const generalWork = (tasks: WorkerTask[]) => tasks.flatMap(({ project, id, seq }) => (project === PERSONAL ? [`${id}:${seq}`] : [])).join();

type Outcome = WorkSummary & { diff: string | undefined; attached: { name: string; data: string }[]; pr: { url?: string; note?: string }; limited: boolean; planned: boolean };

/** A time limit that can stand still. */
class Clock {
  #left: number;
  #since = 0;
  #timer: NodeJS.Timeout | undefined;
  readonly #ring: () => void;

  constructor(ms: number, ring: () => void) {
    this.#left = ms;
    this.#ring = ring;
    this.start();
  }

  start(): void {
    this.#since = Date.now();
    this.#timer = setTimeout(this.#ring, this.#left);
  }

  pause(): void {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#left = Math.max(0, this.#left - (Date.now() - this.#since));
  }
}

const reviewOf = (task: WorkerTask) => (task.review ? (JSON.parse(task.review) as NonNullable<TaskStart["review"]>) : undefined);

const worktreeOf = (task: WorkerTask): Worktree => ({ path: task.path!, branch: task.branch!, base: task.base! });
