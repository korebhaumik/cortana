export const REPEATS = ["hourly", "daily", "weekdays", "weekly", "monthly"] as const;
export type Repeat = (typeof REPEATS)[number];

const HOUR = 3_600_000;

/** Reads a local time like 2026-12-31T09:00. Undefined if there is no such day or time, also because the clocks skip it. */
export function parseTime(text: string): Date | undefined {
  const date = localTime(text);
  return date && writeTime(date) === text.trim() ? date : undefined;
}

/**
 * The same, but a time that the clocks skip becomes the one they show instead. For saved times, which
 * were real where they were saved, but may not be where a hub that took over runs.
 */
export function localTime(text: string): Date | undefined {
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(text.trim());
  if (!match) return undefined;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(year, month - 1, day, hour, minute);
  return date.getMonth() === month - 1 && date.getDate() === day && hour < 24 && minute < 60 ? date : undefined;
}

/** The same form, for a given moment. */
export function writeTime(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * The first repeat after a moment. It counts from the first time, never from the last one, so that
 * a change of the clocks or a short month doesn't shift all later ones.
 */
export function nextTime(first: Date, repeat: Repeat, after: number): number {
  const start = first.getTime();
  if (repeat === "hourly") return start > after ? start : start + (Math.floor((after - start) / HOUR) + 1) * HOUR;
  const [year, month, day] = [first.getFullYear(), first.getMonth(), first.getDate()];
  for (let n = 0; ; n++) {
    const lastDay = new Date(year, month + n + 1, 0).getDate();
    const next =
      repeat === "monthly"
        ? new Date(year, month + n, Math.min(day, lastDay), first.getHours(), first.getMinutes())
        : new Date(year, month, day + n * (repeat === "weekly" ? 7 : 1), first.getHours(), first.getMinutes());
    if (repeat === "weekdays" && (next.getDay() === 0 || next.getDay() === 6)) continue;
    if (next.getTime() > after) return next.getTime();
  }
}

/** A moment in everyday words, on the clock of the Mac that runs the hub, such as "tomorrow 08:00". */
export function clock(at: number, now = Date.now()): string {
  const [date, today] = [new Date(at), new Date(now)];
  const time = writeTime(date).slice(-5);
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const days = Math.round((midnight(date) - midnight(today)) / (24 * HOUR)); // Rounded, since a change of the clocks makes a day longer or shorter.
  const near = { "-1": "yesterday", 0: "today", 1: "tomorrow" }[days];
  if (near) return `${near} ${time}`;
  const form = days > 1 && days < 7 ? { weekday: "long" as const } : { day: "numeric" as const, month: "long" as const, ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const }) };
  return `${date.toLocaleDateString("en-GB", form)} ${time}`;
}
