import type { AgentUsage } from "../protocol.ts";
import { threadOf, type HubTask } from "../store/hub-store.ts";
import type { Link } from "../store/chain-store.ts";
import { CANCEL, type ListCard, type ListPart } from "./chat.ts";
import { iconOf } from "./relay.ts";
import { SCHEDULE_ICONS, type Planned } from "./scheduler.ts";
import { clip, plain } from "./text.ts";
import { clock } from "./times.ts";

/** From here on, it matters when a plan's limit resets. */
export const NEARLY_USED = 80;
/** About as wide as a card on a phone. More would wrap there. */
const BLOCKS = 16;
/** Discord takes 40 parts and 4,000 characters in a card, and each button takes 3 parts. */
const MAX_BUTTONS = 8;
/** More tasks than this in one group are only counted. */
const MAX_SHOWN = 10;

export interface HostUsage {
  host: string;
  /** Undefined if it didn't answer. */
  agents: (Omit<AgentUsage, "id"> & { name: string })[] | undefined;
}

/** How much of each plan is used, on each Mac. */
export function usageCard(hosts: HostUsage[]): ListCard {
  const only = hosts.length === 1 ? hosts[0]! : undefined;
  return {
    parts: [
      { text: `📊 **Plan usage${only ? ` on ${plain(only.host)}` : ""}**` },
      ...hosts.flatMap(({ host, agents }): ListPart[] => {
        const shown = agents?.map(planOf) ?? ["Didn't answer. Try again, and if that doesn't help, update Cortana there."];
        if (only) return shown.flatMap((text): ListPart[] => ["line", { text }]);
        return ["line", { text: [`🖥️ **${plain(host)}**`, ...shown].join("\n") }]; // Discord allows only so many parts.
      }),
    ],
  };
}

function planOf({ name, plan, limits, problem }: Omit<AgentUsage, "id"> & { name: string }): string {
  return [
    `**${plain(name)}**${plan ? ` · ${plain(plan)}` : ""}${problem ? ` · ${plain(problem)}` : ""}`,
    // Names line up only at the start of a line, and in a code box the blocks would be tiny.
    ...shortestFirst(limits).flatMap(({ name: limit, used, resets }) => [
      `${plain(limit)} · **${used}%**${used >= NEARLY_USED ? " ⚠️" : ""}${resets ? ` · resets ${fromNow(resets)}` : ""}`,
      bar(used),
    ]),
  ].join("\n");
}

/** Agents report their limits in different orders. */
const shortestFirst = (limits: AgentUsage["limits"]) => limits.toSorted((a, b) => Number(a.name.startsWith("Week")) - Number(b.name.startsWith("Week")));

/** Discord puts its own times in a gray box. This list is only looked at once, so it needn't stay up to date. */
export function fromNow(at: number, now = Date.now()): string {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < 1) return "any moment now";
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 24 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `in ${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Only empty when nothing is used, and only full when nothing is left. */
export function bar(used: number): string {
  const full = used <= 0 ? 0 : used >= 100 ? BLOCKS : Math.min(BLOCKS - 1, Math.max(1, Math.round((used * BLOCKS) / 100)));
  return "▰".repeat(full) + "▱".repeat(BLOCKS - full);
}

export interface HostStatus {
  name: string;
  online: boolean;
  paused: boolean;
  running: number;
  places: number;
}

/** Each Mac, what is going on and what ended last. */
export function statusCard(hosts: HostStatus[], active: HubTask[], recent: HubTask[]): ListCard {
  const macs = hosts.map(({ name, online, paused, running, places }) => {
    const does = !online ? "offline" : running ? `${running} of ${places} running` : paused ? "paused" : "free";
    return `${online ? "🟢" : "⚪"} **${plain(name)}** ${does}${online && running && paused ? ", paused" : ""}`;
  });
  return {
    parts: [
      { text: macs.join("\n") || "No Mac is set up yet." },
      ...group("In progress", active),
      ...group("Recent", recent),
      ...(active.length || recent.length ? [] : ["line" as const, { text: "No tasks yet." }]),
    ],
  };
}

function group(title: string, tasks: HubTask[]): ListPart[] {
  if (!tasks.length) return [];
  const more = tasks.length - MAX_SHOWN;
  const lines = tasks.slice(0, MAX_SHOWN).map((task) => `${iconOf(task)} <#${threadOf(task)}> · ${plain(clip(task.project, 40))} · ${task.review_of ? "review · " : ""}\`${task.id}\``);
  return ["line", { text: [`**${title}**`, ...lines, ...(more > 0 ? [`and ${more} more`] : [])].join("\n") }];
}

/** What is planned, and what waits for other work. `note` says what a button just did. */
export function schedulesCard(planned: Planned[], links: (Link & { afterTitle: string })[], note = "", now = Date.now()): ListCard {
  const news: ListPart[] = note ? [{ text: `-# ${note}` }] : [];
  const total = planned.length + links.length;
  if (!total) return { parts: [...news, { text: "Nothing is scheduled." }] };
  const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;
  const timed = planned.map(({ id, title, work, repeat, due, running }) => ({
    id,
    title: `${SCHEDULE_ICONS[work.kind]} **${plain(clip(title, 60))}**`,
    when: running ? "Running now" : repeat ? `${capital(repeat)} · next ${clock(due, now)}` : capital(clock(due, now)),
  }));
  const chained = links.map(({ id, title, work, afterTitle }) => ({ id, title: `${SCHEDULE_ICONS[work.kind]} **${plain(clip(title, 60))}**`, when: `After ${plain(clip(afterTitle, 40))}` }));
  // Both groups get some of the buttons.
  const forTimed = Math.min(timed.length, MAX_BUTTONS - Math.min(chained.length, MAX_BUTTONS / 2));
  const rows = (all: typeof timed, buttons: number): ListPart[] => {
    const rest = all.length - buttons;
    return [
      ...all.slice(0, buttons).map(({ id, title, when }): ListPart => ({ text: `${title}\n-# ${when} · ${id}`, button: { label: "Cancel", id: `${CANCEL}${id}` } })),
      ...(rest > 0 ? [{ text: `-# And ${rest} more` }] : []),
    ];
  };
  return {
    parts: [
      { text: `📅 **Planned: ${total}**` },
      ...news,
      ...(timed.length ? ["line" as const, ...rows(timed, forTimed)] : []),
      ...(chained.length ? ["line" as const, { text: "**After other work**" }, ...rows(chained, Math.min(chained.length, MAX_BUTTONS - forTimed))] : []),
    ],
  };
}
