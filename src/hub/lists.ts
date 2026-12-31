import type { AgentUsage } from "../protocol.ts";
import { threadOf, type HubTask } from "../store/hub-store.ts";
import type { ListCard, ListPart } from "./chat.ts";
import { ago, iconOf } from "./relay.ts";
import { clip, plain } from "./text.ts";

/** From here on, it matters when a plan's limit resets. */
export const NEARLY_USED = 80;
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
    ...limits.flatMap(({ name: limit, used, resets }) => [
      `\`${bar(used)} ${`${used}%`.padStart(4)}\` ${plain(limit)}${used >= NEARLY_USED ? " ⚠️" : ""}`,
      ...(resets ? [`-# Resets ${ago(resets)}`] : []),
    ]),
  ].join("\n");
}

/** Only empty when nothing is used, and only full when nothing is left. */
export function bar(used: number): string {
  const full = used <= 0 ? 0 : used >= 100 ? 10 : Math.min(9, Math.max(1, Math.round(used / 10)));
  return "▰".repeat(full) + "▱".repeat(10 - full);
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
