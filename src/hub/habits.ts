import type { HubStore } from "../store/hub-store.ts";
import type { Memory } from "./memory.ts";
import { writeTime } from "./times.ts";

/** What you do here that can become a habit: how a fact puts it, and how the question does. */
const ACTIVITIES = {
  review: ["reviews pull requests", "You reviewed pull requests"],
  plan: ["approves plans", "You approved plans"],
  task: ["starts tasks", "You started tasks"],
  brief: ["asks for a brief", "You asked for a brief"],
} as const;
export type Activity = keyof typeof ACTIVITIES;

const PARTS = ["in the morning", "in the afternoon", "in the evening", "at night"] as const;
const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"].map((day) => `on ${day}`);

const WEEKS = 6;
const DAY = 24 * 3_600_000;
/** How much of the time it has to fit, so that something you do all day long isn't a morning habit. */
const SHARE = 0.7;

/** One thing you did in one part of a day. Nothing about what it was for is kept. */
interface Sighting {
  activity: Activity;
  /** Like 2027-01-10. What you do after midnight still belongs to the evening before. */
  day: string;
  part: number;
}
interface HabitState {
  seen: Sighting[];
  /** Facts you said yes or no to, or made Cortana forget. They aren't asked about again. */
  settled: string[];
}
export interface Habit {
  /** What is saved if you agree. */
  fact: string;
  /** What it is based on. */
  why: string;
  /** The same kind of habit, which this one would replace. */
  replaces?: string;
}

/** Notices when you usually do things. It saves nothing as a fact until you say so, and uses no model. */
export class Habits {
  readonly #store: HubStore;
  readonly #memory: Memory;

  constructor(store: HubStore, memory: Memory) {
    this.#store = store;
    this.#memory = memory;
  }

  #load(): HabitState {
    return JSON.parse(this.#store.setting("habits") ?? '{"seen":[],"settled":[]}');
  }

  #save(state: HabitState): void {
    this.#store.set("habits", JSON.stringify(state));
  }

  /** Call this only for what you did yourself, not for what was scheduled. */
  note(activity: Activity, now = Date.now()): void {
    const state = this.#load();
    const date = new Date(now);
    const hour = date.getHours();
    if (hour < 5) date.setDate(date.getDate() - 1);
    const day = dayOf(date);
    const part = hour < 5 || hour >= 22 ? 3 : hour < 12 ? 0 : hour < 17 ? 1 : 2;
    if (state.seen.some((each) => each.activity === activity && each.day === day && each.part === part)) return;
    this.#save({ ...state, seen: [...recent(state.seen, now), { activity, day, part }] });
  }

  /** Habits that you haven't been asked about yet. */
  found(now = Date.now()): Habit[] {
    const { seen, settled } = this.#load();
    const habits = [...Map.groupBy(recent(seen, now), ({ activity }) => activity)].flatMap(([activity, all]) => [
      ...atTimeOfDay(activity, all),
      ...onWeekday(activity, all),
    ]);
    const open = habits.filter(({ fact }) => !settled.includes(fact));
    if (!open.length) return []; // This runs often, so the facts are only read if they matter.
    const facts = this.#memory.facts();
    return open
      .filter(({ fact }) => !facts.some((known) => known.toLowerCase() === fact.toLowerCase()))
      .map(({ fact, why, others }) => {
        const replaces = facts.find((known) => others.includes(known));
        return { fact, why, ...(replaces ? { replaces } : {}) };
      });
  }

  /** Saves a habit you agreed to, in place of the one it changed from. */
  accept({ fact, replaces }: Habit): { saved: string } | { problem: string } {
    if (replaces) this.#memory.forget(replaces);
    const result = this.#memory.add(fact);
    if ("saved" in result) {
      this.settle(fact);
      // You may go back to it one day.
      if (replaces) this.#unsettle(replaces);
    }
    return result;
  }

  /** Never asks about this fact again. Any other fact is ignored. */
  settle(fact: string): void {
    const state = this.#load();
    if (ALL.has(fact) && !state.settled.includes(fact)) this.#save({ ...state, settled: [...state.settled, fact] });
  }

  #unsettle(fact: string): void {
    const state = this.#load();
    this.#save({ ...state, settled: state.settled.filter((each) => each !== fact) });
  }

  /** Forgets what it noticed and what you answered. Saved facts stay. */
  reset(): void {
    this.#save({ seen: [], settled: [] });
  }
}

const dayOf = (date: Date) => writeTime(date).slice(0, 10);
const weekdayOf = (day: string) => new Date(`${day}T12:00`).getDay();
const recent = (seen: Sighting[], now: number) => seen.filter(({ day }) => day > dayOf(new Date(now - WEEKS * 7 * DAY)));
const factOf = (activity: Activity, when: string) => `The user usually ${ACTIVITIES[activity][0]} ${when}`;
const ALL = new Set((Object.keys(ACTIVITIES) as Activity[]).flatMap((activity) => [...PARTS, ...WEEKDAYS].map((when) => factOf(activity, when))));

/** Needs five days that aren't all in the same week, or one busy week would count. */
function atTimeOfDay(activity: Activity, seen: Sighting[]) {
  const days = new Set(seen.map(({ day }) => day));
  return [...Map.groupBy(seen, ({ part }) => part)].flatMap(([part, all]) => {
    const spread = new Set(all.map(({ day }) => weekOf(day))).size;
    if (all.length < 5 || spread < 2 || all.length / seen.length < SHARE) return [];
    return [describe(activity, PARTS, part, all.length, days.size)];
  });
}

/** Needs four weeks, since a weekday only comes round once in each. */
function onWeekday(activity: Activity, seen: Sighting[]) {
  const days = [...new Set(seen.map(({ day }) => day))];
  return [...Map.groupBy(days, weekdayOf)].flatMap(([weekday, all]) =>
    all.length < 4 || all.length / days.length < SHARE ? [] : [describe(activity, WEEKDAYS, weekday, all.length, days.length)],
  );
}

/** Counts weeks from Monday. */
const weekOf = (day: string) => Math.floor((Date.parse(`${day}T00:00Z`) / DAY + 3) / 7);

function describe(activity: Activity, whens: readonly string[], n: number, fitting: number, days: number) {
  const fact = factOf(activity, whens[n]!);
  return {
    fact,
    why: `${ACTIVITIES[activity][1]} on ${days} days in the last ${WEEKS} weeks, ${fitting === days ? "always" : `${fitting} of them`} ${whens[n]}.`,
    others: whens.map((when) => factOf(activity, when)).filter((other) => other !== fact),
  };
}
