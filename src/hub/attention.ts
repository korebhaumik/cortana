import { createHash } from "node:crypto";
import { isActive } from "../protocol.ts";
import { threadOf, type HubStore } from "../store/hub-store.ts";
import type { ListCard } from "./chat.ts";
import type { Habit, Habits } from "./habits.ts";
import { happenedOf, type Notebook } from "./notebook.ts";
import { planReady } from "./relay.ts";
import { clip, plain } from "./text.ts";
import { clock, writeTime } from "./times.ts";

const HOUR = 3_600_000;
/** Hidden for good, as far as this stage of a decision goes. */
const RATED = Number.MAX_SAFE_INTEGER;
type Topic = "pull" | "goal" | "commitment" | "question" | "plan" | "failure" | "chain" | "pattern" | "habit";
interface Decision {
  key: string;
  topic: Topic;
  score: number;
  text: string;
  thread?: string;
  entry?: string;
  habit?: Habit;
  task?: string;
  alert: boolean;
  stage?: string;
  /** The project of a cluster of failures, and when the latest one happened. */
  failed?: { project: string; last: number };
}
interface Feedback {
  until?: number;
  /** The stage it was in when you rated it. */
  stage?: string;
  sent?: string;
  rated?: boolean;
}
interface AttentionState {
  paused?: boolean;
  day?: string;
  count?: number;
  weights: Partial<Record<Topic, number>>;
  feedback: Record<string, Feedback>;
  /** The latest failure in each project that you were told of or gave feedback on. */
  failures?: Record<string, number>;
}
interface Options {
  store: HubStore;
  notebook: Notebook;
  habits: Habits;
  dependencies(): string[];
  redact(text: string): string;
  mayAct(): boolean;
  alert(card: ListCard, key: string): Promise<void>;
}

// A button belongs to one version of a decision, even across hub changes.
const keyOf = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

/** A rating hides what you saw, but not a deadline that came closer since then. */
function hidden(item: Decision, feedback: Feedback | undefined, now: number): boolean {
  if ((feedback?.until ?? 0) <= now) return false;
  const deadline = item.stage === "soon" || item.stage === "overdue";
  return feedback!.until !== RATED || !deadline || item.stage === feedback!.stage;
}

/** Without this, a cluster looks new each time one of its failures gets old, is cleared or runs again. */
function noteFailure(state: AttentionState, { failed }: Decision): void {
  if (failed) state.failures = { ...state.failures, [failed.project]: failed.last };
}

export class Attention {
  readonly #options: Options;
  #sending = false;

  constructor(options: Options) {
    this.#options = options;
  }

  #load(): AttentionState {
    return JSON.parse(this.#options.store.setting("attention") ?? '{"weights":{},"feedback":{}}');
  }

  #save(state: AttentionState): void {
    this.#options.store.set("attention", JSON.stringify(state));
  }

  preferences(action?: string): string {
    const state = this.#load();
    if (action === "pause" || action === "resume") state.paused = action === "pause";
    if (action === "reset") {
      state.weights = {};
      this.#options.habits.reset();
    }
    if (action) this.#save(state);
    const weights = Object.entries(state.weights).map(([topic, n]) => `${topic} ${n > 0 ? "+" : ""}${n}`);
    return `Suggestions ${state.paused ? "paused" : "on"} · 08:00–22:00 · up to three a day.\nLearned priorities: ${weights.join(", ") || "none yet"}. Use /inbox to give feedback.`;
  }

  #decisions(state: AttentionState, now: number): Decision[] {
    const { store, notebook, habits, dependencies, redact } = this.#options;
    const result: Decision[] = [];
    const waiting = store.waitingOnYou();
    const after = Map.groupBy(dependencies(), (id) => id);
    for (const task of waiting) {
      const blocked = after.get(task.id)?.length ?? 0;
      const question = !!task.question;
      const plan = planReady(task);
      const pull = task.state === "done" && !!task.pr && task.pr_state !== "merged";
      if (!question && !plan && task.state === "done" && !pull) continue;
      const topic = question ? "question" : plan ? "plan" : pull ? "pull" : blocked ? "chain" : "failure";
      const reason = question ? "Answer the agent’s question" : plan ? "Review the plan before work can start" : pull ? "Review the pull request" : `Check why the task ${task.state} before retrying`;
      const title = plain(clip(redact(task.title ?? task.prompt), 90));
      result.push({
        topic, task: task.id, key: keyOf(task.id, task.waits, task.question, topic, blocked), thread: threadOf(task),
        score: (question ? 100 : plan ? 75 : pull ? 45 : 55) + Math.min(blocked * 10, 30),
        text: `${reason} · **${title}** · \`${task.id}\`${question && task.note ? `\n${task.note}` : ""}${blocked ? ` · ${blocked} waiting on this` : ""}`,
        // Existing reminders already cover ordinary questions, plans and failures.
        alert: topic === "chain",
      });
    }

    const failures = Map.groupBy(store.endedSince(now - 24 * HOUR).filter((task) => task.state === "failed" && !task.archived && task.waits !== null), (task) => task.project);
    for (const [project, tasks] of failures) {
      if (tasks.length < 2) continue;
      const last = Math.max(state.failures?.[project] ?? 0, ...tasks.map((task) => task.ended!));
      result.push({
        topic: "pattern", key: keyOf(project, last), failed: { project, last }, score: 62, alert: true,
        text: `${tasks.length} failures in **${plain(clip(redact(project), 60))}** in 24 hours. Compare the logs before retrying ${tasks.slice(-3).map((task) => `<#${threadOf(task)}>`).join(", ")}.`,
      });
    }

    for (const entry of notebook.entries()) {
      const { kind, due, changed } = entry;
      if (entry.state !== "open" || (kind !== "goal" && kind !== "commitment")) continue;
      const task = entry.task && store.get(entry.task);
      const urgent = due !== undefined && due <= now + 24 * HOUR;
      const overdue = due !== undefined && due <= now;
      const review = changed + (kind === "goal" ? 7 : 2) * 24 * HOUR;
      const finished = !!task && !isActive(task.state);
      const { wait, happened } = entry;
      // One that waits for something has nothing to ask until then, but shouldn't be lost if that never happens.
      const late = !!wait && now >= wait.since + 30 * 24 * HOUR;
      if (wait && !wait.problem && !urgent && !late) continue;
      const status = !task ? entry.task ? "Linked task unavailable" : "" : task.question ? "Answer the linked question" :
        planReady(task) ? "Approve or revise the linked plan" : task.state === "done" ? "Verify the result" :
        finished ? `Linked task ${task.state}. Revisit the plan` : `Task ${task.state}`;
      const when = due === undefined ? "" : `${overdue ? "overdue since" : "due"} ${clock(due, now)}`;
      const waits = wait && `${notebook.waitOf(entry)}${wait.problem ? `, but that can't be checked: ${wait.problem}` : ""}`;
      const next = entry.next ?? (happened ? "Still want to do this?" : waits ? "Still worth waiting for?" : kind === "goal" ? "Choose the next milestone" : "Still open or already handled?");
      result.push({
        topic: kind, entry: entry.id, thread: task ? threadOf(task) : undefined,
        // Progress of a linked task updates the card. Only its end makes a new decision.
        key: keyOf(entry.id, changed, ...(happened ? [happened.at] : []), !task ? status : finished ? [task.state, task.ended] : "active"),
        stage: overdue ? "overdue" : urgent ? "soon" : happened ? "happened" : finished ? "finished" : wait?.problem ? "stuck" : `review-${Math.floor((now - review) / (7 * 24 * HOUR))}`,
        score: overdue ? 95 : urgent ? 85 : happened ? 80 : finished ? 70 : now >= review ? 50 : 25,
        text: [`**${plain(entry.text)}**`, when, happened && plain(happenedOf(entry)!), waits && plain(waits), status, plain(next), `\`${entry.id}\``].filter(Boolean).join(" · "),
        alert: urgent || finished || !!happened || !!wait || (now >= review && !task),
      });
    }
    for (const habit of habits.found(now)) {
      const { fact, why, replaces } = habit;
      result.push({
        topic: "habit", habit, key: keyOf("habit", fact), score: 10, alert: true,
        text: `${why}\nSave this as a habit? **${plain(fact)}**${replaces ? `\n-# It replaces: ${plain(replaces)}` : ""}`,
      });
    }
    for (const item of result) item.score += (state.weights[item.topic] ?? 0) * 5;
    return result.sort((a, b) => b.score - a.score);
  }

  #visible(state: AttentionState, now: number): Decision[] {
    return this.#decisions(state, now).filter((item) => !hidden(item, state.feedback[item.key], now));
  }

  focus(now = Date.now()): string | undefined {
    // Whether to save a habit is never what to tackle first.
    const [first, second] = this.#visible(this.#load(), now).filter(({ topic }) => topic !== "habit");
    if (!first) return;
    return [`**First** · ${clip(first.text, 260)}`, ...(second ? [`**Then** · ${clip(second.text, 180)}`] : []), "-# /inbox for decisions"].join("\n");
  }

  decisions(now = Date.now()) {
    return this.#visible(this.#load(), now).map((item) => ({ ...item, card: this.#card(item, false, "Decision") }));
  }

  #card(item: Decision, more = false, heading = "Suggestion"): ListCard {
    const button = (label: string, action: string) => ({ label, id: `inbox:${action}:${item.key}` });
    return {
      tone: "yellow",
      parts: [{ text: `**${heading}** · ${item.topic}\n${item.text}` }],
      buttons: [
        ...this.#actions(item),
        ...(item.thread ? [{ label: "Open thread", threadId: item.thread }] : []),
        ...(item.entry ? [button("Mark done", "done")] : []),
        ...(item.habit ? [button("Yes, save it", "save"), button("Later (24h)", "later"), button("No", "refuse")] :
          [button("Later (24h)", "later"), button("Useful", "useful"), button("Dismiss", "dismiss")]),
        ...(more ? [button("Next", "next")] : []),
      ],
    };
  }

  #actions(item: Decision) {
    const { store } = this.#options;
    const task = item.task && store.get(item.task);
    if (!task) return [];
    if (item.topic === "pull") return [...(task.pr_state === "ready" ? [] : ["ready"]), "merge"].map((name) =>
      ({ label: name === "ready" ? "Mark ready" : "Merge", id: `decision:${item.key}:${name}` }));
    if (item.topic !== "plan" && item.topic !== "question") return [];
    const kind = item.topic === "plan" ? "build" : "answer";
    return store.openMessages(task.id).flatMap(({ message_id }) => store.actionsOn(message_id)
      .filter((action) => action.kind === kind && (kind === "build" || JSON.parse(action.data).questionId === task.question))
      .map(({ label, id }) => ({ label: label === "Dismiss" ? "Dismiss question" : clip(this.#options.redact(label), 80), id: `decision:${item.key}:${id}` }))).slice(0, 19);
  }

  inbox(data = "", now = Date.now()): ListCard {
    const state = this.#load();
    const items = this.#visible(state, now);
    const [action, key] = data.split(":");
    const index = items.findIndex((item) => item.key === key);
    const item = items[index];
    if (action === "save" || action === "refuse") return this.#answerHabit(item?.habit, action === "save");
    if (item && action && action !== "next") {
      const feedback = state.feedback[item.key] ??= {};
      noteFailure(state, item);
      if (action === "done" && item.entry) {
        this.#options.notebook.apply({ action: "done", id: item.entry }, "command", now);
      } else if (action === "later") {
        feedback.until = now + 24 * HOUR;
        delete feedback.sent;
      } else if (action === "dismiss" || action === "useful") {
        if (!feedback.rated) {
          const weight = (state.weights[item.topic] ?? 0) + (action === "useful" ? 1 : -1);
          state.weights[item.topic] = Math.max(-4, Math.min(4, weight));
          feedback.rated = true;
        }
        feedback.until = RATED;
        feedback.stage = item.stage;
      }
      this.#save(state);
      return this.inbox("", now);
    }
    if (!items.length) return { parts: [{ text: "Your inbox is clear. /waiting still shows tasks that need you." }] };
    const position = action === "next" ? (index + 1) % items.length : 0;
    return this.#card(items[position]!, items.length > 1, `Decision ${position + 1} of ${items.length}`);
  }

  #answerHabit(habit: Habit | undefined, save: boolean): ListCard {
    const { habits } = this.#options;
    const say = (text: string): ListCard => ({ parts: [{ text }] });
    if (!habit) return say("That question is closed. /memory shows what I remember.");
    if (!save) {
      habits.settle(habit.fact);
      return say("I won't save that, or ask about it again.");
    }
    const result = habits.accept(habit);
    return say("saved" in result ? `Saved: ${plain(result.saved)}\n-# /forget removes it.` : result.problem);
  }

  async check(now = Date.now()): Promise<void> {
    const { mayAct, alert } = this.#options;
    if (this.#sending || !mayAct()) return;
    const state = this.#load();
    const date = new Date(now);
    if (state.paused || date.getHours() < 8 || date.getHours() >= 22) return;
    const day = writeTime(date).slice(0, 10);
    if (state.day === day && (state.count ?? 0) >= 3) return;
    const all = this.#decisions(state, now);
    const keys = new Set(all.map((item) => item.key));
    const item = all.find((each) => each.alert && state.feedback[each.key]?.sent !== (each.stage ?? "sent") && !hidden(each, state.feedback[each.key], now));
    if (!item || !mayAct()) return;
    this.#sending = true;
    try {
      await alert(this.#card(item), item.key);
      if (!mayAct()) return;
      // A button or command may have changed preferences during the send.
      const current = this.#load();
      for (const key of Object.keys(state.feedback)) if (!keys.has(key)) delete current.feedback[key];
      const feedback = current.feedback[item.key] ??= {};
      noteFailure(current, item);
      if (!hidden(item, feedback, now)) feedback.sent = item.stage ?? "sent";
      current.count = current.day === day ? (current.count ?? 0) + 1 : 1;
      current.day = day;
      this.#save(current);
    } finally {
      this.#sending = false;
    }
  }
}
