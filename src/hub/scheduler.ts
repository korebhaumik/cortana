import { randomBytes } from "node:crypto";
import type { PostTo, Schedule, ScheduleStore, Work } from "../store/schedule-store.ts";
import type { Research } from "./research.ts";
import type { Launch, TaskRequest } from "./tools.ts";
import type { ListCard, Reply } from "./chat.ts";
import { clip, plain } from "./text.ts";
import { clock, localTime, nextTime, parseTime, writeTime, type Repeat } from "./times.ts";

const MINUTE = 60_000;
const MAX_SCHEDULES = 50;
const DAY = 24 * 60 * MINUTE;
/** Longer findings than this are cut. */
const MAX_FINDINGS = 8000;

export interface SchedulerOptions {
  store: ScheduleStore;
  /** Posts in the channel you asked in, or else the main one. Cortana's session doesn't see it. */
  post(message: Reply, channelId?: string): Promise<void>;
  /** Posts in the alerts channel. It can notify you. */
  insights?(message: Reply): Promise<void>;
  insightsChannelId?: string;
  alert(message: Reply, notify?: boolean): Promise<void>;
  /** Starts a coding task now. */
  startTask(start: TaskRequest, title: string, id?: string, channelId?: string): Promise<Launch>;
  /** Without it, there is no research. */
  research?: Research | undefined;
  /** Puts together what happened since then and what is next. */
  brief(since: number): Promise<ListCard>;
  /** Whether every Mac is connected, so that a brief can be complete. */
  allConnected(): boolean;
  redact(text: string): string;
  mayAct(): boolean;
  /** Runs something that a move of the hub should wait for. */
  act(work: () => Promise<void>): Promise<void>;
  /** Whether to report this failure, so that something that fails every hour doesn't say so each time. */
  mayComplain(id: string): boolean;
  /** One-off work is over, or research found something. Without findings, whatever waits for it can't start. */
  ended?(id: string, title: string, found?: string): void;
  log(line: string): void;
  everyMs?: number | undefined;
  /** How long a task may wait for a Mac to connect, for example just after waking up. */
  retryMs?: number | undefined;
  now?(): number;
}

/** `running` says that it is being done right now. */
export type Planned = Schedule & { running: boolean };

/** Does things later: reminders, research and tasks. What is due stays saved until it is done. */
export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void>; launch?: Launch }>();
  /** When a task first couldn't start. */
  readonly #tried = new Map<string, number>();
  /** Research runs one at a time, since it uses your plan. */
  #researching: Promise<void> = Promise.resolve();
  #timer: NodeJS.Timeout | undefined;
  #closing = false;

  constructor(options: SchedulerOptions) {
    this.#options = options;
  }

  /** Looks at the clock often rather than waiting for one moment, because a Mac may sleep through that. */
  start(): void {
    this.#timer = setInterval(() => this.check(), this.#options.everyMs ?? 10_000);
    this.check();
  }

  async close(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#timer);
    const running = [...this.#running.values()];
    for (const { abort } of running) abort.abort();
    await Promise.all(running.map(({ done }) => done));
  }

  /** Without a time, it is due at once. */
  add(title: string, work: Work, at?: string, repeat?: Repeat, id = randomBytes(3).toString("hex")): string {
    const { store } = this.#options;
    if (work.kind === "research" && !this.#options.research) return "Research is off on this hub.";
    if (store.all().length >= MAX_SCHEDULES) return `There are already ${MAX_SCHEDULES} schedules. Cancel one first.`;
    if (repeat && !at) return "Give the first time in `at` as well.";
    const now = this.#now();
    const first = at === undefined ? new Date(now) : parseTime(at);
    if (!first && localTime(at!)) return `The clocks skip ${at!.trim()}, because they go forward then. Choose another time.`;
    if (!first) return `"${at}" isn't a time. Use the user's local time, like ${writeTime(new Date(now))}.`;
    // "In a minute" may just have passed by the time Cortana has worked it out.
    if (!repeat && first.getTime() < now - 2 * MINUTE) return `That time has passed. It is ${writeTime(new Date(now))} now.`;
    const due = repeat ? nextTime(first, repeat, now - 2 * MINUTE) : first.getTime();
    const schedule = { id, title: clip(this.#options.redact(title).replace(/\s+/g, " ").trim(), 100), work, first: writeTime(first), repeat: repeat ?? null, due };
    store.add(schedule);
    this.check();
    const destination = work.kind === "research" || work.kind === "brief" ? work.postTo ?? "alerts" : undefined;
    const place = destination === "alerts" && this.#options.insights
      ? ` The result goes to ${this.#options.insightsChannelId ? `<#${this.#options.insightsChannelId}>` : "Cortana's main channel"}.`
      : destination ? ` ${PLACES[destination]}` : "";
    return at === undefined ? `Started \`${schedule.id}\` in the background.${place}` : `Scheduled: ${line(schedule)}${place && `.${place}`}`;
  }

  cancel(id: string): string | Promise<string> {
    const schedule = this.#options.store.get(id.trim().toLowerCase());
    if (!schedule) return "There's no schedule with that ID.";
    const running = this.#running.get(schedule.id);
    running?.abort.abort();
    if (schedule.work.kind === "task" && running) return this.#cancelStarting(schedule, running);
    this.#options.store.remove(schedule.id);
    if (!schedule.repeat) this.#options.ended?.(schedule.id, schedule.title);
    return `Cancelled: ${plain(schedule.title)}`;
  }

  /** A start that is under way can't be taken back, so this waits to see whether the task did start. */
  async #cancelStarting({ id, title, repeat }: Schedule, running: { done: Promise<void>; launch?: Launch }): Promise<string> {
    await running.done;
    const removed = this.#options.store.remove(id);
    const { outcome, text } = running.launch ?? {};
    if (outcome === "started") return `**${plain(title)}** had just started${repeat ? ", but won't be repeated" : ", so it was too late to cancel it"}. Stop it in its thread if you don't want it.`;
    this.#tried.delete(id);
    const failed = outcome === "failed";
    if ((removed || failed) && !repeat) this.#options.ended?.(id, title);
    return `Cancelled: ${plain(title)}${failed ? `. It was just starting, but ${text}` : ""}`;
  }

  list(): string[] {
    return this.#options.store.all().map((schedule) => line(schedule, this.#running.has(schedule.id)));
  }

  /** Everything that is planned, the next first. */
  all(): Planned[] {
    return this.#options.store.all().map((schedule) => ({ ...schedule, running: this.#running.has(schedule.id) }));
  }

  /** What is planned until then, except for briefs, which show this. */
  until(time: number): Schedule[] {
    return this.#options.store.all().filter(({ due, work }) => due <= time && work.kind !== "brief");
  }

  /** Whether a brief comes at least every weekday. */
  get hasBrief(): boolean {
    return this.#options.store.all().some(({ work, repeat }) => work.kind === "brief" && (repeat === "hourly" || repeat === "daily" || repeat === "weekdays"));
  }

  check(): void {
    if (this.#closing || !this.#options.mayAct()) return;
    for (const schedule of this.#options.store.all()) {
      if (schedule.due > this.#now()) break;
      if (this.#running.has(schedule.id)) continue;
      const abort = new AbortController();
      const done = this.#options
        .act(() => this.#run(schedule, abort.signal))
        .catch((error: unknown) => this.#options.log(`could not finish the schedule ${schedule.id}: ${reasonOf(error)}`)) // It is still due, so it is tried again.
        .finally(() => this.#running.delete(schedule.id));
      this.#running.set(schedule.id, { abort, done });
    }
  }

  async #run(schedule: Schedule, signal: AbortSignal): Promise<void> {
    const { work } = schedule;
    if (work.kind === "reminder") {
      await this.#options.alert(`⏰ ${work.text}${this.#lateness(schedule)}`, true);
      this.#finish(schedule);
    } else if (work.kind === "task") await this.#task(schedule, work, signal);
    else if (work.kind === "brief") await this.#brief(schedule, work, signal);
    else {
      const turn = this.#researching.then(() => this.#research(schedule, work, signal));
      this.#researching = turn.catch(() => {});
      await turn;
    }
  }

  async #task(schedule: Schedule, { start, channelId }: Extract<Work, { kind: "task" }>, signal: AbortSignal): Promise<void> {
    const { startTask, alert, retryMs = 10 * MINUTE } = this.#options;
    // You may be at work in that project by now, so it doesn't start hours later than you expect.
    if (this.#now() - schedule.due > 60 * MINUTE) {
      await alert(`⚠️ **${plain(schedule.title)}** didn't start, because Cortana wasn't running at the time.${this.#lateness(schedule)} Ask me if you still want it.`);
      return this.#finish(schedule);
    }
    let broke = false; // Part of it may have happened, so it isn't tried again.
    const { outcome, text } = await startTask(start, schedule.title, schedule.repeat ? undefined : schedule.id, channelId).catch((error: unknown) => ((broke = true), { outcome: "refused" as const, text: plain(reasonOf(error)) }));
    if (outcome !== "refused") {
      this.#running.get(schedule.id)!.launch = { outcome, text }; // If it failed, its thread and the alerts channel already say so.
      return this.#finish(schedule, undefined, true);
    }
    if (signal.aborted && !broke) return; // You don't want it any more, so why it couldn't start is no news.
    const since = this.#tried.get(schedule.id) ?? this.#now();
    this.#tried.set(schedule.id, since);
    if (!broke && this.#now() - since < retryMs) return;
    await alert(`⚠️ **${plain(schedule.title)}** couldn't start: ${text}`);
    this.#finish(schedule);
  }

  async #brief(schedule: Schedule, { postTo, channelId }: Extract<Work, { kind: "brief" }>, signal: AbortSignal): Promise<void> {
    const { store, brief, allConnected, retryMs = 2 * MINUTE } = this.#options;
    // Macs take a moment to connect after this one woke up.
    const since = this.#tried.get(schedule.id) ?? this.#now();
    this.#tried.set(schedule.id, since);
    if (!allConnected() && this.#now() - since < Math.min(retryMs, 2 * MINUTE)) return;
    let { result } = schedule;
    if (result === null) {
      result = JSON.stringify(await brief(schedule.last ? Number(schedule.last) : this.#now() - (schedule.repeat === "weekly" ? 7 : 1) * DAY));
      if (this.#gone(schedule, signal)) return;
      store.setResult(schedule.id, result);
    }
    const card = cardFrom(result);
    const due = this.#late(schedule) ? `It was due ${clock(schedule.due, this.#now())}.` : "";
    await this.#tell(postTo, card ? { ...card, parts: [...card.parts, ...(due ? [{ text: `-# ${due}` }] : [])] } : `${result}${due && ` (${due})`}`, channelId);
    this.#finish(schedule, String(this.#now()));
  }

  #tell(postTo: PostTo, message: Reply, channelId?: string): Promise<void> {
    // Older schedules stored the default background destination as "alerts".
    if (postTo === "alerts" && this.#options.insights) return this.#options.insights(message);
    return postTo === "here" ? this.#options.post(message, channelId) : this.#options.alert(message, postTo === "ping");
  }

  /** It was cancelled, or this hub no longer acts. */
  #gone({ id }: Schedule, signal: AbortSignal): boolean {
    return signal.aborted || this.#closing || !this.#options.mayAct() || !this.#options.store.get(id);
  }

  async #research(schedule: Schedule, work: Extract<Work, { kind: "research" }>, signal: AbortSignal): Promise<void> {
    const { store, research, mayComplain } = this.#options;
    const tell = (text: string) => this.#tell(work.postTo ?? "alerts", text, work.channelId);
    const gone = () => this.#gone(schedule, signal);
    if (gone()) return;
    let { result } = schedule;
    if (result === null) {
      try {
        const found = await research!({ ...work, previous: schedule.last ?? undefined }, signal);
        if (gone()) return;
        if (found === undefined) return this.#finish(schedule);
        result = clip(found, MAX_FINDINGS);
        store.setResult(schedule.id, result); // If Discord can't be reached, only the post is tried again.
      } catch (error) {
        if (gone()) return;
        if (mayComplain(schedule.id)) {
          const message = `⚠️ **${plain(schedule.title)}** didn't work: ${plain(reasonOf(error))}`;
          if (work.postTo === "alerts" || !work.postTo) await this.#options.alert(message);
          else await tell(message);
        }
        return this.#finish(schedule);
      }
    }
    await tell(`🔎 **${plain(schedule.title)}**${this.#lateness(schedule)}\n${result}`);
    this.#finish(schedule, result);
  }

  /** Repeats that were missed are not made up for. */
  #finish({ id, title, work, first, repeat, last }: Schedule, found?: string, started = false): void {
    this.#tried.delete(id);
    if (repeat) this.#options.store.advance(id, nextTime(localTime(first)!, repeat, this.#now()), found ?? last);
    else this.#options.store.remove(id);
    const findings = work.kind === "research" ? found : undefined;
    if (findings !== undefined || (!repeat && !started)) this.#options.ended?.(id, title, findings);
  }

  #late({ due }: Schedule): boolean {
    return this.#now() - due > 15 * MINUTE;
  }

  #lateness(schedule: Schedule): string {
    return this.#late(schedule) ? ` (It was due <t:${Math.round(schedule.due / 1000)}:f>.)` : "";
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }
}

const PLACES: Record<PostTo, string> = {
  here: "The result will be posted in this channel.",
  alerts: "The result goes to the alerts channel.",
  ping: "The result goes to the alerts channel, with a ping.",
};

/** A brief that was saved. Undefined if it is still from when briefs were text. */
function cardFrom(saved: string): ListCard | undefined {
  try {
    const card = JSON.parse(saved) as ListCard | null;
    return Array.isArray(card?.parts) ? card : undefined;
  } catch {
    return undefined;
  }
}

export const SCHEDULE_ICONS = { reminder: "⏰", research: "🔎", task: "🛠️", brief: "☀️", follow_up: "↪️" };

function line({ id, title, work, repeat, due }: Pick<Schedule, "id" | "title" | "work" | "repeat" | "due">, running = false): string {
  const time = `<t:${Math.round(due / 1000)}:f>`;
  return `\`${id}\` ${SCHEDULE_ICONS[work.kind]} ${plain(title)} · ${running ? "running now" : repeat ? `${repeat}, next ${time}` : time}`;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "unknown error");
