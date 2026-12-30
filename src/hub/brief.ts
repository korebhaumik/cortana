import type { AgentUsage } from "../protocol.ts";
import { threadOf, type HubTask } from "../store/hub-store.ts";
import { moment } from "./relay.ts";
import { clip, plain } from "./text.ts";

/** More than this in one group is only counted. */
const MAX_SHOWN = 10;
/** From here on, it matters when a plan's limit resets. */
const NEARLY_USED = 80;

export interface BriefParts {
  since: number;
  /** Tasks that ended since then. */
  ended: HubTask[];
  active: HubTask[];
  /** What needs you, ready to show. */
  waiting: string;
  /** What is planned for the next 24 hours, ready to show. */
  planned: string[];
  usage: { host: string; agents: (Omit<AgentUsage, "id"> & { name: string })[] }[];
  redact(text: string): string;
}

/** Everything the hub knows that is worth a look in the morning. It is put together without a model. */
export function writeBrief({ since, ended, active, waiting, planned, usage, redact }: BriefParts): string {
  const done = ended.filter(({ state }) => state === "done").length;
  const broken = ended.length - done;
  const happened = [...(done ? [`${done} finished`] : []), ...(broken ? [`${broken} failed or interrupted`] : [])].join(", ");
  const running = active.map((task) => `- \`${task.id}\` ${plain(clip(redact(task.prompt), 80))} · <#${threadOf(task)}> · ${task.state}${task.state === "waiting" ? " for a plan limit" : ""}`);
  const used = usage.flatMap(({ host, agents }) => {
    const shown = agents.filter(({ limits }) => limits.length).map(({ name, limits }) => `${plain(name)} ${limits.map(limit).join(", ")}`);
    return shown.length ? [`- **${plain(host)}**: ${shown.join(" · ")}`] : [];
  });
  return [
    "☀️ **Your brief**",
    `Tasks since ${moment(since)}: ${happened || "none ended"}.`,
    "",
    waiting,
    ...group("⚙️ **In progress**", running),
    ...group("📅 **Next 24 hours**", planned),
    ...group("📊 **Plan usage**", used),
  ].join("\n");
}

function group(title: string, lines: string[]): string[] {
  if (!lines.length) return [];
  const more = lines.length - MAX_SHOWN;
  return ["", title, ...lines.slice(0, MAX_SHOWN), ...(more > 0 ? [`- and ${more} more`] : [])];
}

const limit = ({ name, used, resets }: AgentUsage["limits"][number]) => `${plain(name)} ${used}%${used >= NEARLY_USED && resets ? ` (resets <t:${Math.round(resets / 1000)}:R>)` : ""}`;

