import { isUtf8 } from "node:buffer";
import { MODEL_NAMES } from "../agents/profiles.ts";
import { isActive, type TaskEvent } from "../protocol.ts";
import { randomBytes } from "node:crypto";
import { threadOf, type Action, type HubTask } from "../store/hub-store.ts";
import { LONG_ANSWER, type BinaryFile, type Button, type Chat, type Said, type StatusCard, type TextFile } from "./chat.ts";
import { clip, closed, forDiscord, plain, split, withoutLocalLinks } from "./text.ts";

const ICONS = { queued: "⏳", running: "⚙️", waiting: "⏸️", done: "✅", failed: "❌", stopped: "⏹️", interrupted: "⚠️" };

const WORDS = { queued: "Queued", running: "Running", waiting: "Waiting for a plan limit", done: "Done", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted" };
const TONES = { queued: "gray", running: "blue", waiting: "yellow", done: "green", failed: "red", stopped: "gray", interrupted: "red" } as const;

/** How a post's note begins when it says what changed, not why a task ended. */
const CHANGED = /^(?:\d+ commits?, \d|⚠️ \d+ uncommitted)/;

/** Leaves room to say later what became of a message's buttons. */
const ROOM = 1900;

/** Kept with a message's other buttons, so that it stays when they go. */
const LINK = "link";

/** Called once a message with buttons is there, so that they can be saved. */
export type Posted = (messageId: string, text: string, actions: Action[]) => void;

/** What you can do about a result, below it. */
export interface Ending {
  buttons: Omit<Action, "id">[];
  posted: Posted;
  notify?: boolean;
}

/** What a task's post is made from. */
export type StatusTask = Pick<
  HubTask,
  "id" | "project" | "host" | "prompt" | "title" | "model" | "reasoning" | "state" | "branch" | "thread_id" | "created_at" | "began" | "ended" | "waits" | "note" | "question" | "pr" | "pr_state" | "resumes" | "planning" | "stopping" | "last_seq"
>;

/** Longer answers than this come as a file. */
const LONG = 6000;

/** Shows task progress as one edited post, and answers as messages in the task's thread. */
export class Relay {
  readonly #chat: Chat;
  readonly #redact: (text: string) => string;
  readonly #everyMs: number;
  readonly #log: (line: string) => void;
  readonly #activity = new Map<string, string>();
  readonly #offline = new Set<string>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  #sending = Promise.resolve();

  constructor(chat: Chat, redact: (text: string) => string, log: (line: string) => void, everyMs = 3000) {
    this.#chat = chat;
    this.#redact = redact;
    this.#log = log;
    this.#everyMs = everyMs;
  }

  status(task: StatusTask): StatusCard {
    const { id, state, question, stopping, branch, pr, pr_state: pulled } = task;
    const active = isActive(state);
    const offline = active && this.#offline.has(task.host);
    const activity = state === "running" && !offline && !question ? this.#activity.get(id) : undefined;
    const plan = planReady(task);
    const asks = active && !!question;
    const [when, at] = asks
      ? ["asked", task.waits]
      : state === "queued"
        ? ["added", task.created_at]
        : active
          ? ["started", task.began]
          : [state === "done" ? "finished" : "ended", task.ended];
    return {
      tone: offline ? "gray" : plan || asks ? "yellow" : TONES[state],
      head: `${iconOf(task)} **${plain(clip(this.#redact(task.title ?? task.prompt), 200))}**`,
      body: [
        ...this.#standing(task, { plan, asks, offline, activity }),
        ["Project", `${plain(task.project)} on ${plain(task.host)}`],
        // The exact version matters once there is a result.
        ["Model", `${plain(active ? shortName(task.model) : task.model)}, ${plain(task.reasoning)}`],
        ...(branch ? [["Branch", `\`${branch}\``]] : []),
        ...(pulled ? [["Pull request", pulled === "merged" ? "Merged" : "Ready for review"]] : []),
      ]
        .map(([label, text]) => `**${label}** · ${text}`)
        .join("\n"),
      foot: `-# \`${id}\`${at ? ` · ${when} ${ago(at)}` : ""}`,
      buttons: [
        ...(asks || plan ? [{ label: "Open thread", threadId: threadOf(task) }] : []),
        ...(active && !asks && !stopping ? [{ label: "Stop", id: `stop:${id}` }] : []),
        // Without any event, the Mac doesn't know this task.
        ...((state === "failed" || state === "interrupted") && task.last_seq ? [{ label: "Resume", id: `resume:${id}` }] : []),
        ...(pr ? [{ label: "Open pull request", url: pr }] : []),
        // Each shows what it is about to do first.
        ...(pr && !active && !plan && pulled !== "merged" ? [...(pulled ? [] : [{ label: "Mark ready", id: `ready:${id}` }]), { label: "Merge", id: `merge:${id}` }] : []),
      ],
    };
  }

  /** The first lines of a task's post: what it does, needs or has done. */
  #standing(task: StatusTask, { plan, asks, offline, activity }: { plan: boolean; asks: boolean; offline: boolean; activity?: string }): [string, string][] {
    const { state, note, stopping } = task;
    if (plan) return [["Plan ready", "waiting for your go-ahead"]];
    const lines = note?.split("\n") ?? [];
    const away: [string, string][] = offline ? [["Status", `🔌 ${plain(task.host)} is offline${stopping ? ", stop pending" : ""}`]] : [];
    if (asks) return [["Needs your answer", lines.join(" ") || "in the thread"], ...away];
    if (offline) return away;
    if (isActive(state)) {
      if (stopping) return [["Status", "Stopping"]];
      if (state === "running") return [[task.planning ? "Planning" : "Now", activity ?? "Getting started"]];
      const resumes = state === "waiting" && task.resumes ? `, goes on ${moment(task.resumes)}` : "";
      return [["Status", `${WORDS[state]}${task.planning ? ", only planning" : ""}${resumes}`]];
    }
    const why = (state === "failed" || state === "interrupted") && lines[0] && !CHANGED.test(lines[0]) ? lines.shift() : undefined;
    return [
      ...(why ? [[WORDS[state], why] as [string, string]] : state === "done" && lines.length ? [] : [["Status", WORDS[state]] as [string, string]]),
      ...(lines.length ? [["Result", lines.join(" · ")] as [string, string]] : []),
    ];
  }

  /** What a task's post says about its question. */
  questionNote(text: string): string {
    return plain(clip(this.#redact(withoutLocalLinks(text)), 300));
  }

  /** What a task's post says about how it ended. The thread has the rest. */
  endNote({ state, text, branch, commits, files, uncommitted, planned }: Extract<TaskEvent, { kind: "finished" }>): string | null {
    if (planned && state === "done") return null;
    const line = this.#redact(withoutLocalLinks(text)).trim().split("\n")[0]!;
    const why = state === "failed" || state === "interrupted" ? plain(clip(/^.+?[.!?](?=\s|$)/.exec(line)?.[0] ?? line, 200)) : "";
    return [
      ...(why ? [why] : []),
      ...(branch && (commits || files.length) ? [`${count(commits, "commit")}, ${count(files.length, "file")} changed`] : []),
      ...(branch && uncommitted ? [`⚠️ ${count(uncommitted, "uncommitted change")}`] : []),
    ].join("\n") || null;
  }

  /** Marks a host's tasks while it can't be reached. */
  setOffline(host: string, offline: boolean, tasks: HubTask[]): void {
    if (offline) this.#offline.add(host);
    else this.#offline.delete(host);
    for (const task of tasks) this.#refresh(task, true);
  }

  update(task: HubTask): void {
    this.#refresh(task, true);
  }

  show(task: HubTask, event: TaskEvent, ending?: Ending): void {
    switch (event.kind) {
      case "queued":
        this.#refresh(task, true);
        this.say(task, `⏳ Queued, with ${count(event.ahead, "task")} ahead.`, true);
        break;
      case "running":
      case "waiting":
        this.#activity.delete(task.id);
        this.#refresh(task, true);
        break;
      case "settings":
        this.#refresh(task, false);
        break;
      case "activity":
        this.#activity.set(task.id, withCode(this.#redact(event.text)));
        this.#refresh(task, false);
        break;
      case "notice":
        this.say(task, event.text, event.quiet);
        break;
      case "question":
      case "answered":
        this.#refresh(task, true);
        break;
      case "finished":
        this.#activity.delete(task.id);
        this.#refresh(task, true);
        this.#finished(task, event, ending);
        break;
    }
  }

  #finished(task: HubTask, event: Extract<TaskEvent, { kind: "finished" }>, ending?: Ending): void {
    const icon = event.planned && event.state === "done" ? "📝" : ICONS[event.state];
    const answer = this.#redact(withoutLocalLinks(event.text));
    const readable = forDiscord(answer);
    const files: (TextFile | BinaryFile)[] = [];
    // Discord only knows a heading, list, quote or code block at the start of a line.
    let shown = `${icon}${/^\s*(?:#|>|```|[-*+] |\d+[.)] )/.test(readable) ? "\n" : " "}${closed(readable)}`;
    if (readable.length > LONG) {
      shown = closed(clip(shown, 1500));
      files.push({ name: LONG_ANSWER, text: `${icon} ${answer}` });
    }
    if (event.diff) files.push({ name: "changes.diff", text: this.#redact(event.diff) });
    for (const { name, data } of event.attached) {
      const bytes = Buffer.from(data, "base64");
      files.push({ name: this.#redact(name), ...(isUtf8(bytes) ? { text: this.#redact(bytes.toString()) } : { bytes }) });
    }
    const actions = ending?.buttons.map(withId) ?? [];
    const links = event.pr?.url ? [{ label: "Open pull request", kind: LINK, data: event.pr.url, task_id: actions[0]?.task_id ?? task.id }].map(withId) : [];
    const buttons = [...actions.map(({ id, label }) => ({ id, label })), ...linksIn(links)];
    const post = async (text: string, attached: typeof files = []) => {
      const id = await this.#chat.send(threadOf(task), text, { files: attached, buttons, notify: ending?.notify ?? false });
      if (actions.length) ending!.posted(id, text, [...actions, ...links]);
    };
    const parts = split([shown, ...footer(task, event, readable.length > LONG)].join("\n"), ROOM);
    const last = parts.pop()!;
    for (const part of parts) this.#queue(async () => void (await this.#chat.send(threadOf(task), part)));
    this.#queue(async () => {
      try {
        await post(last, files);
      } catch (error) {
        if (!files.length) throw error;
        // Most likely the bot may not attach files. The words matter more.
        this.#log(`Discord did not accept the attachments: ${error instanceof Error ? error.message : "unknown error"}`);
        const again = split(`${last}\n\n⚠️ I couldn't attach ${files.map(({ name }) => name).join(" and ")}. Does the bot have the Attach Files permission?`, ROOM);
        const end = again.pop()!;
        for (const part of again) await this.#chat.send(threadOf(task), part);
        await post(end);
      }
    });
  }

  /** Silent ones are only about progress. */
  say(task: HubTask, text: string, silent = false): void {
    for (const part of split(forDiscord(this.#redact(text)))) this.#queue(async () => void (await this.#chat.send(threadOf(task), part, { silent })));
  }

  /** Posts buttons in the task's thread, after everything already said there. */
  offer(task: HubTask, text: string, buttons: Omit<Action, "id">[], posted: Posted, notify = false): void {
    const actions = buttons.map(withId);
    const shown = clip(this.#redact(text), ROOM);
    this.#queue(async () => posted(await this.#chat.sendCard(shown, actions, threadOf(task), notify), shown, actions));
  }

  /** Takes the buttons off a message. Links among them stay. */
  closeOffer(task: HubTask, messageId: string, text: string, actions: Action[]): void {
    this.#queue(() => this.#chat.closeCard(messageId, text, threadOf(task), linksIn(actions)));
  }

  /** What was said in the task's thread, including everything that is still on its way there. */
  history(task: HubTask): Promise<Said[]> {
    return this.#inTurn(() => this.#chat.history(threadOf(task)));
  }

  /** Closes the task's thread, after everything already said there. False if the thread is gone. */
  archive(task: HubTask): Promise<boolean> {
    return this.#inTurn(() => this.#chat.archive(threadOf(task)));
  }

  /** Deletes the task's thread and its status post for good. Asks once more when its turn comes, and returns false if it should stay after all. */
  delete(task: HubTask, begin: () => boolean): Promise<boolean> {
    return this.#inTurn(async () => {
      if (!begin()) return false;
      await this.#chat.deleteThread(threadOf(task), task.status_id, task.channel_id ?? undefined);
      return true;
    });
  }

  /** Does something after everything queued so far, and says how it went. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.#queue(() => work().then(resolve, (error: unknown) => {
        reject(error);
        throw error;
      }));
    });
  }

  /** Waits for everything queued so far. */
  async settle(): Promise<void> {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    await this.#sending;
  }

  #refresh(task: HubTask, now: boolean): void {
    if (task.review_of) return; // It speaks in the other task's thread, whose status isn't its own.
    const edit = () => {
      this.#timers.delete(task.id);
      this.#queue(() => this.#chat.editStatus(task.status_id, this.status(task), task.channel_id ?? undefined));
    };
    if (now) {
      clearTimeout(this.#timers.get(task.id));
      edit();
    } else if (!this.#timers.has(task.id)) {
      this.#timers.set(task.id, setTimeout(edit, this.#everyMs));
    }
  }

  /** One at a time, so messages arrive in order. */
  #queue(work: () => Promise<void>): void {
    this.#sending = this.#sending.then(work).catch((error: unknown) => {
      this.#log(`Discord did not accept a message: ${error instanceof Error ? error.message : "unknown error"}`);
    });
  }
}

/** A plan that you can approve or change. */
export const planReady = (task: Partial<Pick<HubTask, "planning" | "state">>) => !!task.planning && task.state === "done";

/** Shows at a glance how a task stands. */
export const iconOf = (task: Pick<HubTask, "planning" | "state" | "question">) => (planReady(task) ? "📝" : isActive(task.state) && task.question ? "❓" : ICONS[task.state]);

/** Discord shows it in your own time zone. */
export const moment = (ms: number) => `<t:${Math.round(ms / 1000)}:f>`;

/** One short line, in which only pairs of backticks keep their meaning. */
function withCode(text: string): string {
  const line = clip(text.replace(/\s+/g, " ").trim(), 120);
  const parts = line.split("`");
  if (parts.length % 2 === 0 && !line.endsWith("…")) return plain(line);
  return parts.map((part, n) => (n % 2 ? `\`${part}\`` : part && `${/^\s/.test(part) ? " " : ""}${plain(part)}${/\s$/.test(part) ? " " : ""}`)).join("");
}

/** The name you use for a model. OpenCode's stay whole, since "OpenCode" wouldn't say which it is. */
function shortName(model: string): string {
  const name = model.includes("/") ? undefined : MODEL_NAMES.find((known) => model.split(/[^a-z]+/).includes(known));
  return name && name !== "opencode" ? `${name[0]!.toUpperCase()}${name.slice(1)}` : model;
}

/** Discord keeps it up to date. */
export const ago = (ms: number) => `<t:${Math.round(ms / 1000)}:R>`;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const withId = (button: Omit<Action, "id">): Action => ({ ...button, id: randomBytes(8).toString("hex") });

const linksIn = (actions: Action[]): Button[] => actions.filter(({ kind }) => kind === LINK).map(({ label, data }) => ({ label, url: data }));

/** The small lines below a result. */
function footer(task: HubTask, { state, branch, commits, files, uncommitted, pr, planned }: Extract<TaskEvent, { kind: "finished" }>, shortened: boolean): string[] {
  const changed = commits || files.length ? `${count(commits, "commit")} · ${count(files.length, "file")} changed` : "nothing committed";
  return [
    ...(shortened ? [`Shortened. The full answer is in ${LONG_ANSWER}`] : []),
    ...(planned && state === "done" ? ["Nothing changes until you say so. Write here to change the plan."] : []),
    ...(task.kind === "review" && state === "done" ? [`Reviewed by ${plain(task.model)}, ${plain(task.reasoning)}`] : []),
    ...(branch && !planned
      ? [
          `${plain(branch)} · ${changed}`,
          ...(uncommitted ? [`⚠️ ${count(uncommitted, "uncommitted change")} left in the worktree`] : []),
          ...(pr?.note ? [`No pull request: ${pr.note.replace(/\s+/g, " ")}`] : []),
        ]
      : []),
  ].map((line) => `-# ${line}`);
}
