import type { AgentId } from "../agents/commands.ts";
import type { AgentReport } from "../protocol.ts";
import { plain } from "./text.ts";

export interface HostView {
  name: string;
  online: boolean;
  paused: boolean;
  projects: string[];
  active: number;
  maxTasks: number;
  portable: boolean;
  /** On battery, and set not to take work then. */
  savingPower: boolean;
  /** Undefined while the host is still checking. */
  agents: AgentReport | undefined;
}

export interface Wish {
  project: string;
  agent: AgentId;
  /** A host you named. Part of the name is enough. */
  host?: string | undefined;
  /** Where this project normally runs. */
  usual?: string | undefined;
}

/**
 * The host you name wins, as long as it can do the work at all. Otherwise: the project's usual
 * host, then a Mac that stays put, then the least busy.
 */
export function chooseHost(hosts: HostView[], wish: Wish): { host: HostView } | { problem: string } {
  if (wish.host) {
    const found = findHost(hosts, wish.host);
    if (!found) return { problem: `I don't know a single host matching "${plain(wish.host)}". See \`/hosts list\`.` };
    // Battery and sign-in are only reasons to look elsewhere. If you insist, it gets the task.
    const obstacle = blocked(found, wish);
    return obstacle ? { problem: `${plain(found.name)} ${obstacle}.` } : { host: found };
  }
  const reasons = hosts.map((host) => [host, blocked(host, wish) ?? unsuitable(host, wish)] as const);
  const able = reasons.filter(([, reason]) => !reason).map(([host]) => host);
  if (!able.length) {
    const list = reasons.map(([host, reason]) => `- ${plain(host.name)} ${reason}`).join("\n");
    return { problem: `No host can take this right now:\n${list}` };
  }
  const usual = (host: HostView) => Number(host.name.toLowerCase() === wish.usual?.toLowerCase());
  able.sort((a, b) => usual(b) - usual(a) || Number(a.portable) - Number(b.portable) || load(a) - load(b));
  return { host: able[0]! };
}

/** The share of its places in use, so a Mac that takes more tasks fills up later. */
const load = (host: HostView) => host.active / host.maxTasks;

/** An exact name, or a part that only one host has. */
export function findHost<T extends { name: string }>(hosts: T[], text: string): T | undefined {
  const wanted = text.trim().toLowerCase();
  const exact = hosts.find(({ name }) => name.toLowerCase() === wanted);
  const partial = wanted ? hosts.filter(({ name }) => name.toLowerCase().includes(wanted)) : [];
  return exact ?? (partial.length === 1 ? partial[0] : undefined);
}

function blocked(host: HostView, { project }: Wish): string | undefined {
  if (!host.online) return "is offline";
  if (host.paused) return "is paused";
  if (!host.projects.includes(project)) return `has no project called "${plain(project)}"`;
  return undefined;
}

function unsuitable(host: HostView, { agent }: Wish): string | undefined {
  const report = host.agents?.find(({ id }) => id === agent);
  if (report && !report.ready) return `can't use ${agent}: ${plain(report.detail)}`;
  if (host.savingPower) return `is on battery. Plug it in, or name it with \`host:\` to use it anyway`;
  return undefined;
}
