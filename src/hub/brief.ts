import type { HubTask } from "../store/hub-store.ts";
import type { Schedule } from "../store/schedule-store.ts";
import { threadOf } from "../store/hub-store.ts";
import type { ListCard, ListPart } from "./chat.ts";
import { bar, NEARLY_USED, type HostUsage } from "./lists.ts";
import { iconOf } from "./relay.ts";
import { SCHEDULE_ICONS } from "./scheduler.ts";
import { clip, plain } from "./text.ts";
import { clock } from "./times.ts";

/** More than this in one group is only counted. Discord takes 4,000 characters in a card. */
const MAX_SHOWN = 6;

export interface BriefParts {
  since: number;
  /** Tasks that ended since then. */
  ended: HubTask[];
  active: HubTask[];
  /** What needs you and what is still open, ready to show, and whether anything needs you. */
  waiting: { parts: ListPart[]; any: boolean };
  /** What is planned for the next 24 hours. */
  planned: Pick<Schedule, "title" | "due" | "work">[];
  usage: HostUsage[];
  now?: number;
}

/** Everything the hub knows that is worth a look in the morning. It is put together without a model. */
export function writeBrief({ since, ended, active, waiting, planned, usage, now = Date.now() }: BriefParts): ListCard {
  const done = ended.filter(({ state }) => state === "done").length;
  const broken = ended.length - done;
  const happened = [...(done ? [`${done} finished`] : []), ...(broken ? [`${broken} failed or interrupted`] : [])].join(" · ");
  // Those with a question are already among what needs you.
  const running = active.filter(({ question }) => !question).map((task) => `${iconOf(task)} <#${threadOf(task)}> · ${plain(clip(task.project, 40))}`);
  const next = planned.map(({ title, due, work }) => `${clock(due, now).replace(/^today /, "")} · ${SCHEDULE_ICONS[work.kind]} ${plain(clip(title, 60))}`);
  return {
    tone: waiting.any ? "yellow" : "green",
    parts: [
      { text: `☀️ **Your brief**\n-# Since ${clock(since, now)} · ${happened || "nothing ended"}` },
      "line",
      ...waiting.parts,
      ...group("In progress", running),
      ...group("Next 24 hours", next),
      ...group("Plan usage", plans(usage, now)),
    ],
  };
}

function group(title: string, lines: string[]): ListPart[] {
  if (!lines.length) return [];
  const more = lines.length - MAX_SHOWN;
  return ["line", { text: [`**${title}**`, ...lines.slice(0, MAX_SHOWN), ...(more > 0 ? [`and ${more} more`] : [])].join("\n") }];
}

/** The fullest limit of each plan. `/usage` shows them all. */
function plans(usage: HostUsage[], now: number): string[] {
  return usage.flatMap(({ host, agents = [] }) =>
    agents.flatMap(({ name, limits }) => {
      if (!limits.length) return [];
      const { name: limit, used, resets } = limits.reduce((most, each) => (each.used > most.used ? each : most));
      const where = usage.length > 1 ? ` on ${plain(host)}` : "";
      const nearly = used >= NEARLY_USED ? ` ⚠️${resets ? ` · resets ${clock(resets, now)}` : ""}` : "";
      return [`${plain(name)}${where} · ${plain(limit)} **${used}%**${nearly}\n${bar(used)}`];
    }),
  );
}
