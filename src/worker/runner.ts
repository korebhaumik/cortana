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

  constructor(options: RunnerOptions) {
    this.#options = options;
    for (const task of options.store.unfinished()) {
      this.#finish(task.id, "interrupted", "The worker restarted while this was running. Reply here to continue.");
    }
  }

  start(request: TaskStart): void {
    const { store, config } = this.#options;
    if (store.get(request.taskId)) return; // Already have it: never do the same work twice.
    store.add({ ...request, id: request.taskId });
    if (!Object.hasOwn(config.projects, request.project)) {
      return this.#finish(request.taskId, "failed", `This host has no project called "${request.project}".`);
    }
    if (this.#runs.size >= config.maxTasks) {
      return this.#finish(request.taskId, "failed", "This host is already at its task limit.");
    }
    this.#launch(request.taskId, async () => {
      const project = config.projects[request.project]!;
      const path = join(this.#options.worktrees, request.project, request.taskId);
      const tree = await createWorktree(project.path, path, request.branch, project.base);
      store.setWorktree(request.taskId, tree);
      return brief(tree.branch, request.prompt);
    });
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
    if (!task.path) return emit(taskId, { kind: "notice", text: "This task never started, so there is nothing to continue." });
    if (this.#runs.size >= config.maxTasks) {
      return emit(taskId, { kind: "notice", text: "This host is at its task limit. Send that again when a task finishes." });
    }
    this.#launch(taskId, async () => (task.session_id ? text : brief(task.branch!, `${task.prompt}\n\n${text}`)));
  }

  stop(taskId: string): void {
    this.#end(taskId, { state: "stopped", reason: "Stopped at your request." });
  }

  /** Ends every task, for a clean shutdown. */
  async close(): Promise<void> {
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

  #launch(taskId: string, prepare: () => Promise<string>): void {
    const run: Run = { waiting: [] };
    this.#runs.set(taskId, run);
    const work = this.#execute(taskId, run, prepare).finally(() => this.#work.delete(work));
    this.#work.add(work);
  }

  async #execute(taskId: string, run: Run, prepare: () => Promise<string>): Promise<void> {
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
      const first = await prepare();
      const task = store.get(taskId)!;
      store.setState(taskId, "running");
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
      this.#runs.delete(taskId);
    }
    const task = store.get(taskId)!;
    const work = task.path ? await summarize(worktreeOf(task)).catch(() => undefined) : undefined;
    if (run.ending) this.#finish(taskId, run.ending.state, run.ending.reason, work);
    else if (failure) this.#finish(taskId, "failed", failure, work);
    else this.#finish(taskId, "done", text.trim() || "Finished without a summary.", work);

    // Messages that arrived while the session was closing.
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
