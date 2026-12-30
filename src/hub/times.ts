export const REPEATS = ["hourly", "daily", "weekdays", "weekly", "monthly"] as const;
export type Repeat = (typeof REPEATS)[number];

const HOUR = 3_600_000;

/** Reads a local time like 2026-12-31T09:00. Undefined if there is no such day or time. */
export function parseTime(text: string): Date | undefined {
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
