import { randomBytes } from "node:crypto";
import type { Schedule, ScheduleStore, Work } from "../store/schedule-store.ts";
import { clip, plain } from "./text.ts";
import { nextTime, parseTime, writeTime, type Repeat } from "./times.ts";

const MINUTE = 60_000;
const MAX_SCHEDULES = 50;

export interface SchedulerOptions {
  store: ScheduleStore;
  /** Posts in the alerts channel. It can notify you. */
  alert(text: string, notify?: boolean): Promise<void>;
  redact(text: string): string;
  mayAct(): boolean;
  /** Runs something that a move of the hub should wait for. */
  act(work: () => Promise<void>): Promise<void>;
  log(line: string): void;
  everyMs?: number | undefined;
  now?(): number;
}

/** Does things later: reminders, for now. What is due stays saved until it is done. */
export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #running = new Map<string, Promise<void>>();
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
    await Promise.all(this.#running.values());
  }

  add(title: string, work: Work, at?: string, repeat?: Repeat): string {
    const { store } = this.#options;
    if (store.all().length >= MAX_SCHEDULES) return `There are already ${MAX_SCHEDULES} schedules. Cancel one first.`;
    if (!at) return "Give the first time in `at` as well.";
    const now = this.#now();
    const first = parseTime(at);
    if (!first) return `"${at}" isn't a time. Use the user's local time, like ${writeTime(new Date(now))}.`;
    // "In a minute" may just have passed by the time Cortana has worked it out.
    if (!repeat && first.getTime() < now - 2 * MINUTE) return `That time has passed. It is ${writeTime(new Date(now))} now.`;
    const due = repeat ? nextTime(first, repeat, now - 2 * MINUTE) : first.getTime();
    const schedule = { id: randomBytes(3).toString("hex"), title: clip(this.#options.redact(title).replace(/\s+/g, " ").trim(), 100), work, first: writeTime(first), repeat: repeat ?? null, due };
    store.add(schedule);
    this.check();
    return `Scheduled: ${line(schedule)}`;
  }

  cancel(id: string): string {
    const schedule = this.#options.store.get(id.trim().toLowerCase());
    if (!schedule || !this.#options.store.remove(schedule.id)) return "There's no schedule with that ID.";
    return `Cancelled: ${plain(schedule.title)}`;
  }

  list(): string[] {
    return this.#options.store.all().map((schedule) => line(schedule, this.#running.has(schedule.id)));
  }

  check(): void {
    if (this.#closing || !this.#options.mayAct()) return;
    for (const schedule of this.#options.store.all()) {
      if (schedule.due > this.#now()) break;
      if (this.#running.has(schedule.id)) continue;
      const done = this.#options
        .act(() => this.#run(schedule))
        .catch((error: unknown) => this.#options.log(`could not finish the schedule ${schedule.id}: ${reasonOf(error)}`)) // It is still due, so it is tried again.
        .finally(() => this.#running.delete(schedule.id));
      this.#running.set(schedule.id, done);
    }
  }

  async #run(schedule: Schedule): Promise<void> {
    await this.#options.alert(`⏰ ${schedule.work.text}${this.#lateness(schedule)}`, true);
    this.#finish(schedule);
  }

  /** Repeats that were missed are not made up for. */
  #finish({ id, first, repeat }: Schedule): void {
    if (repeat) this.#options.store.advance(id, nextTime(parseTime(first)!, repeat, this.#now()));
    else this.#options.store.remove(id);
  }

  #lateness({ due }: Schedule): string {
    return this.#now() - due > 15 * MINUTE ? ` (It was due <t:${Math.round(due / 1000)}:f>.)` : "";
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }
}

const ICONS = { reminder: "⏰" };

function line({ id, title, work, repeat, due }: Pick<Schedule, "id" | "title" | "work" | "repeat" | "due">, running = false): string {
  const time = `<t:${Math.round(due / 1000)}:f>`;
  return `\`${id}\` ${ICONS[work.kind]} ${plain(title)} · ${running ? "running now" : repeat ? `${repeat}, next ${time}` : time}`;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "unknown error");
