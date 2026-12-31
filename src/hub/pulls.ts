import { isActive, MERGE_METHODS, type MergeMethod, type PullAnswer, type PullChange, type PullDetails } from "../protocol.ts";
import { threadOf, type HubStore, type HubTask } from "../store/hub-store.ts";
import { SURE, type ListCard, type Reply } from "./chat.ts";
import { clip, plain } from "./text.ts";

export interface PullsOptions {
  store: HubStore;
  /** Asks the task's Mac, which asks GitHub. */
  ask(host: string, taskId: string, change?: PullChange): Promise<PullAnswer | undefined>;
  connected(host: string): boolean;
  /** Its thread is being deleted. */
  deleting(taskId: string): boolean;
  redact(text: string): string;
  mayAct(): boolean;
  /** Shows a task's new state on its post. */
  update(task: HubTask): void;
  say(task: HubTask, text: string): void;
}

const HOW: Record<MergeMethod, string> = { SQUASH: "Squash into one commit", MERGE: "Merge commit", REBASE: "Rebase" };

/** Marks a task's pull request as ready, or merges it. Each takes two presses, and the second is for exactly what the first one showed. */
export class Pulls {
  readonly #options: PullsOptions;
  /** Tasks whose pull request is being changed. */
  readonly #busy = new Set<string>();

  constructor(options: PullsOptions) {
    this.#options = options;
  }

  /** A button on a task's post. It changes nothing, and shows what would happen. */
  async look(does: "ready" | "merge", taskId: string, messageId: string): Promise<Reply> {
    const task = this.#options.store.get(taskId);
    if (task?.status_id !== messageId) return "I don't know this task any more.";
    const no = this.#refuses(task);
    if (no) return no;
    const answer = await this.#options.ask(task.host, taskId);
    if (!answer) return this.#silent(task);
    const { pull, problem } = answer;
    if (!pull) return `I couldn't check the pull request: ${plain(problem ?? "GitHub didn't answer")}.`;
    this.#keep(task, pull);
    if (pull.state !== "OPEN") return over(pull);
    if (does === "ready" && !pull.draft) return "It is already marked as ready for review.";
    if (does === "merge" && pull.conflicts) {
      return `It has conflicts with \`${pull.base}\`, so it can't be merged. Write in <#${threadOf(task)}> that its agent should bring in \`${pull.base}\` and solve them, then press **Merge** again.`;
    }
    return this.#question(does, task, pull);
  }

  /** Your yes, from the ID of the button. */
  async change(id: string): Promise<Reply> {
    const [, ready, merge, head, how] = /^(?:ready:(\w+)|merge:(\w+):([0-9a-f]{40}):([A-Z]+))$/.exec(id) ?? [];
    const task = this.#options.store.get(ready ?? merge ?? "");
    const method = MERGE_METHODS.find((known) => known === how);
    if (!task || (merge && !method)) return card("I don't know this task any more.");
    const no = this.#refuses(task) ?? (this.#busy.has(task.id) ? "I'm already on it." : undefined);
    if (no) return card(no);
    this.#busy.add(task.id);
    try {
      return card(await this.#change(task, merge ? { does: "merge", head: head!, method: method! } : { does: "ready" }));
    } finally {
      this.#busy.delete(task.id);
    }
  }

  async #change(task: HubTask, change: PullChange): Promise<string> {
    if (!this.#options.connected(task.host)) return this.#silent(task);
    const answer = await this.#options.ask(task.host, task.id, change);
    if (!answer) return `${plain(task.host)} didn't answer in time, so I don't know if that worked. Look at [the pull request](<${task.pr}>) before you try again.`;
    const { pull, problem } = answer;
    if (pull) this.#keep(task, pull);
    if (pull?.state === "MERGED") {
      if (task.pr_state === "merged") return over(pull);
      const text = `🔀 Merged into \`${pull.base}\`.`;
      // Writing in a closed thread would open it again.
      if (this.#options.mayAct() && !this.#options.store.get(task.id)?.archived) this.#options.say(task, text);
      return text;
    }
    const why = problem && plain(this.#options.redact(problem));
    if (pull?.state === "CLOSED") return over(pull);
    if (change.does === "ready") return why || !pull || pull.draft ? `I couldn't mark it as ready: ${why ?? "GitHub didn't say why"}.` : "It is ready for review now.";
    if (why) return `I couldn't merge it: ${why}.`;
    if (!pull) return `I don't know if that worked. Look at [the pull request](<${task.pr}>) before you try again.`;
    return "GitHub took the request but hasn't merged it yet. It may be waiting in the repository's merge queue.";
  }

  #question(does: "ready" | "merge", task: HubTask, pull: PullDetails): ListCard {
    const { checks, review, unpublished, toMain, base, draft } = pull;
    const { failed, running, all } = checks;
    const warnings = [
      ...(failed ? [`${count(failed, "check")} failed`] : []),
      ...(running ? [`${count(running, "check")} still running`] : []),
      ...(review ? [review === "CHANGES_REQUESTED" ? "A reviewer asked for changes" : "It still needs an approving review"] : []),
      ...(toMain ? [] : [`This goes into \`${base}\`, not into the main branch`]),
      ...(unpublished ? [`${count(unpublished, "commit")} of this task ${unpublished === 1 ? "is" : "are"} only on ${plain(task.host)} and won't be included`] : []),
    ].map((warning) => `⚠️ ${warning}`);
    const text = [
      does === "merge" ? `**Merge this into \`${base}\`?**` : "**Mark this as ready for review?**",
      `[${plain(clip(this.#options.redact(pull.title), 200))}](<${task.pr}>)`,
      ...(does === "merge" ? [`**How** · ${HOW[pull.method]}${draft ? ", after marking it as ready" : ""}`] : ["Its reviewers may be notified."]),
      `**Checks** · ${!all ? "none" : failed || running ? `${all - failed - running} of ${all} passed` : `all ${all} passed`}`,
      ...warnings,
    ].join("\n");
    const id = does === "merge" ? `${SURE}merge:${task.id}:${pull.head}:${pull.method}` : `${SURE}ready:${task.id}`;
    return { tone: warnings.length ? "yellow" : "blue", parts: [{ text }], buttons: [{ label: does === "merge" ? "Yes, merge it" : "Yes, mark it ready", id }] };
  }

  /** Remembers what GitHub says, also if you did that there. */
  #keep(task: HubTask, pull: PullDetails): void {
    const { store, mayAct, update } = this.#options;
    if (!mayAct()) return;
    const now = store.get(task.id);
    if (!now || now.pr !== task.pr) return;
    const state = pull.state === "MERGED" ? "merged" : pull.state === "OPEN" && !pull.draft ? "ready" : null;
    if (pull.state !== "OPEN" && now.waits && !isActive(now.state)) store.stopWaiting(task.id, now.waits);
    if (state === now.pr_state) return;
    store.setPullState(task.id, state);
    update(store.get(task.id)!);
  }

  #refuses(task: HubTask): string | undefined {
    if (this.#options.deleting(task.id)) return "That task's thread is being deleted.";
    if (!task.pr) return "It has no pull request.";
    if (isActive(task.state)) return "The task is working again. Wait until it's done, or stop it first.";
    return undefined;
  }

  #silent(task: HubTask): string {
    return this.#options.connected(task.host) ? `${plain(task.host)} didn't answer in time. Try again.` : `${plain(task.host)} isn't connected. Try again when it's back.`;
  }
}

const card = (text: string): ListCard => ({ parts: [{ text }] });
const over = ({ state, base }: PullDetails) => (state === "MERGED" ? `It is already merged into \`${base}\`.` : "It was closed on GitHub. Open it again there first.");
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
