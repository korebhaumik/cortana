import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { AgentCommand, AgentId } from "../agents/commands.ts";
import { profileFor } from "../agents/profiles.ts";
import type { Readiness } from "../agents/readiness.ts";
import { AgentSession } from "../agents/session.ts";
import type { WorkerConfig } from "../config.ts";
import type { FinalState, TaskEvent, TaskStart } from "../protocol.ts";
import type { WorkerStore, WorkerTask } from "../store/worker-store.ts";
import { createWorktree, summarize, type Worktree } from "./git.ts";

const STOP_GRACE_MS = 5000;
const MAX_TEXT = 100_000;

const brief = (branch: string, request: string) => `${request}

---
You are working unattended in your own git worktree, on the branch ${branch}. Do the work, run the relevant checks, and commit it on this branch with a brief Conventional Commits message. Don't push, switch branches or open a pull request. If you can't continue without an answer, ask in your final message and stop. Finish with a short summary of what changed and how you checked it.`;

const COMMIT_REMINDER =
  "There are uncommitted changes. Commit the ones that belong to this task and remove anything temporary you created. Then repeat your short summary.";

interface Run {
  session?: AgentSession;
  waiting: string[];
  ending?: { state: FinalState; reason: string };
}

export interface RunnerOptions {
  config: WorkerConfig;
  store: WorkerStore;
  agents: Record<AgentId, AgentCommand>;
  check(id: AgentId): Promise<Readiness>;
  worktrees: string;
  emit(taskId: string, event: TaskEvent): void;
}

/** Runs tasks on this host. A task keeps its worktree and conversation, so a later message can continue it. */
export class Runner {
  readonly #options: RunnerOptions;
  readonly #runs = new Map<string, Run>();
  readonly #work = new Set<Promise<void>>();
  #creating: Promise<unknown> = Promise.resolve();
  #closing = false;

  constructor(options: RunnerOptions) {
    this.#options = options;
    for (const task of options.store.inState("running")) {
      this.#finish(task.id, "interrupted", "The worker restarted while this was running. Reply here to continue.");
    }
    this.#startNext();
  }

  start(request: TaskStart): void {
    const { store, config } = this.#options;
    if (store.get(request.taskId)) return; // Already have it: never do the same work twice.
    store.add({ ...request, id: request.taskId, wanted: request.branch });
    if (!Object.hasOwn(config.projects, request.project)) {
      return this.#finish(request.taskId, "failed", `This host has no project called "${request.project}".`);
    }
    this.#queued(request.taskId);
  }

  async message(taskId: string, text: string): Promise<void> {
    const { store, config, emit } = this.#options;
    const task = store.get(taskId);
    if (!task) return;
    const run = this.#runs.get(taskId);
    if (run) {
      if (run.ending) return emit(taskId, { kind: "notice", text: "This task is stopping. Send that again once it has." });
      if (await run.session?.steer(text)) return;
      // The run may have finished while we asked. If so, this message starts the next one.
      if (this.#runs.get(taskId) !== run) return this.message(taskId, text);
      run.waiting.push(text);
      if (run.session && !run.session.canSteer) {
        emit(taskId, { kind: "notice", text: "This agent can't take messages while it works, so it gets yours next." });
      }
      return;
    }
    if (task.state === "queued") {
      store.addPending(taskId, text);
      return emit(taskId, { kind: "notice", text: "Added. The agent gets it when this task starts." });
    }
    if (!task.path && !Object.hasOwn(config.projects, task.project)) {
      return emit(taskId, { kind: "notice", text: `This host has no project called "${task.project}".` });
    }
    store.enqueue(taskId, text);
    this.#queued(taskId);
  }

  stop(taskId: string): void {
    const ending = { state: "stopped", reason: "Stopped at your request." } as const;
    if (this.#runs.has(taskId)) return this.#end(taskId, ending);
    if (this.#options.store.get(taskId)?.state !== "queued") return;
    this.#options.store.clearPending(taskId);
    this.#finish(taskId, ending.state, "Stopped before it started.");
  }

  /** Ends running tasks, for a clean shutdown. Queued ones stay queued for next time. */
  async close(): Promise<void> {
    this.#closing = true;
    for (const id of this.#runs.keys()) {
      this.#end(id, { state: "interrupted", reason: "The worker shut down. Reply here to continue." });
    }
    await Promise.all(this.#work);
  }

  #end(taskId: string, ending: NonNullable<Run["ending"]>): void {
    const run = this.#runs.get(taskId);
    if (!run || run.ending) return;
    run.ending = ending;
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
      const run: Run = { waiting: [] };
      this.#runs.set(task.id, run);
      store.setState(task.id, "running");
      const work = this.#execute(task.id, run).finally(() => {
        this.#work.delete(work);
        this.#startNext();
      });
      this.#work.add(work);
    }
  }

  /** Makes the worktree if this is the first run, and returns what to tell the agent. */
  async #prepare(task: WorkerTask): Promise<string> {
    const { store, config, worktrees } = this.#options;
    let { branch } = task;
    if (!task.path) {
      const project = Object.hasOwn(config.projects, task.project) && config.projects[task.project];
      if (!project) throw new Error(`This host has no project called "${task.project}".`);
      // One at a time, so two tasks can't pick the same branch name.
      const creating = this.#creating.then(() =>
        createWorktree(project.path, join(worktrees, task.project, task.id), task.wanted, project.base),
      );
      this.#creating = creating.catch(() => {});
      const tree = await creating;
      store.setWorktree(task.id, tree);
      ({ branch } = tree);
    }
    const { pending } = store.get(task.id)!;
    store.clearPending(task.id);
    if (task.session_id) return pending ?? "Continue.";
    return brief(branch!, pending ? `${task.prompt}\n\n${pending}` : task.prompt);
  }

  async #execute(taskId: string, run: Run): Promise<void> {
    const { store, config, agents, check, emit } = this.#options;
    const profile = profileFor(store.get(taskId)!.model, config.opencodeModel);
    const minutes = config.taskMinutes;
    const limit = setTimeout(
      () => this.#end(taskId, { state: "failed", reason: `Reached the ${minutes} minute limit. Reply here to continue.` }),
      minutes * 60_000,
    );
    let text = "";
    let failure: string | undefined;
    try {
      const first = await this.#prepare(store.get(taskId)!);
      const task = store.get(taskId)!;
      emit(taskId, { kind: "running", branch: task.branch! });
      if (!run.ending) {
        run.session = await AgentSession.open({
          agent: agents[profile.agent],
          cwd: task.path!,
          settings: { model: profile.model, thought_level: task.reasoning, mode: profile.mode },
          resumeId: task.session_id ?? undefined,
          onUpdate: (update) => {
            text = nextText(text, update);
            if (update.sessionUpdate === "tool_call" && update.title) {
              emit(taskId, { kind: "activity", text: update.title });
            }
          },
        });
        store.setSession(taskId, run.session.id);
        const { model = task.model, thought_level: reasoning = "default" } = run.session.applied;
        emit(taskId, { kind: "settings", model, reasoning });
        if (reasoning !== task.reasoning && task.reasoning !== "medium") {
          emit(taskId, { kind: "notice", text: `${model} has no ${task.reasoning} reasoning, so it is using ${reasoning}.` });
        }
      }
      let reminded = false;
      for (let next: string | undefined = first; next !== undefined && !run.ending; ) {
        text = "";
        const reason = await run.session!.prompt(next);
        if (reason !== "end_turn" && !run.ending) failure = `The agent stopped early (${reason}).`;
        next = run.waiting.shift();
        if (next === undefined && !failure && !reminded && (await summarize(worktreeOf(task))).uncommitted > 0) {
          reminded = true;
          next = run.waiting.shift() ?? COMMIT_REMINDER;
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : JSON.stringify(error);
      const state = run.ending ? undefined : await check(profile.agent);
      if (state && !state.ready) failure = `${profile.agent} is ${state.detail}`;
    } finally {
      clearTimeout(limit);
      await run.session?.close();
    }
    const task = store.get(taskId)!;
    const work = task.path ? await summarize(worktreeOf(task)).catch(() => undefined) : undefined;
    if (run.ending) this.#finish(taskId, run.ending.state, run.ending.reason, work);
    else if (failure) this.#finish(taskId, "failed", failure, work);
    else this.#finish(taskId, "done", text.trim() || "Finished without a summary.", work);

    // Only now, so a message that arrives during the summary can't start a second run beside this one.
    this.#runs.delete(taskId);
    if (!run.waiting.length) return;
    if (run.ending || failure) emit(taskId, { kind: "notice", text: "Your last message wasn't delivered. Send it again to continue." });
    else await this.message(taskId, run.waiting.join("\n\n"));
  }

  #finish(taskId: string, state: FinalState, text: string, work?: Awaited<ReturnType<typeof summarize>>): void {
    const { store, emit } = this.#options;
    store.setState(taskId, state);
    const branch = store.get(taskId)?.branch ?? undefined;
    emit(taskId, { kind: "finished", state, text: text.slice(0, MAX_TEXT), branch, commits: 0, files: [], uncommitted: 0, ...work });
  }
}

const worktreeOf = (task: WorkerTask): Worktree => ({ path: task.path!, branch: task.branch!, base: task.base! });

/** Keeps only what the agent said after its last action, which is its answer. */
function nextText(text: string, update: SessionUpdate): string {
  if (update.sessionUpdate === "tool_call") return "";
  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") return text + update.content.text;
  return text;
}
