import type { Cleaned, Leftover, Picked, Survey } from "../protocol.ts";
import { threadOf, type HubTask } from "../store/hub-store.ts";
import type { ListCard, ListPart } from "./chat.ts";
import { clip, plain, space } from "./text.ts";

const MAX_KEPT = 10;
/** Discord takes 40 parts and 4,000 characters in a card. */
const MAX_PROJECTS = 10;
const ROOM = 2900;
/** What Discord takes in one menu. */
const MAX_OPTIONS = 25;

/** Something to pick in the menu: a single thing, or everything of one kind in a project. */
interface Option {
  value: string;
  label: string;
  detail: string;
  what: Leftover;
  names: string[];
}

export const REMOVE_PICKED = "Remove what I picked";
export const KEEP = "Keep everything";

export interface LeftoverOptions {
  host: string;
  survey: Pick<Survey, "trees" | "files" | "general" | "about">;
  /** Undefined for a task whose thread was deleted. */
  taskOf(id: string): Pick<HubTask, "title" | "prompt" | "thread_id" | "review_of"> | undefined;
  redact(text: string): string;
}

/** Says which project and thread each thing on a host belongs to. */
export class Leftovers {
  readonly #options: LeftoverOptions;

  constructor(options: LeftoverOptions) {
    this.#options = options;
  }

  /** Asks what may go. The last line says what you picked, or what you answered. */
  card(picked: string[], last?: string): ListCard {
    const { trees, files, general } = this.#options.survey;
    const [inTrees, inFiles] = [new Set(trees.names), new Set(files.names)];
    const ids = [...new Set([...trees.names, ...files.names])];
    const groups = this.#byProject(ids, ROOM, (id) => {
      const { treeBytes = 0, fileBytes = 0 } = this.#fact(id) ?? {};
      return [...(inTrees.has(id) ? [`worktree ${space(treeBytes)}`] : []), ...(inFiles.has(id) ? [`attachments ${space(fileBytes)}`] : [])];
    });
    const sizes = this.kinds().map(({ what, names, bytes }) => `${NOUNS[what](names.length)}, ${space(bytes)}`);
    const names = general.names.map((name) => plain(clip(this.#options.redact(name), 60))).join(", ");
    const notes = [
      "What you remove is deleted for good.",
      ...(trees.names.length ? ["Worktrees are pushed, and come back if you go on with their task. Files that Git ignores, such as a local `.env`, don't."] : []),
    ];
    return {
      tone: last ? "gray" : "yellow",
      parts: [
        { text: `🧹 **Clean up ${plain(this.#options.host)}**\n-# ${sizes.join(" · ")}` },
        ...groups.flatMap((text): ListPart[] => ["line", { text }]),
        ...(general.names.length ? ["line" as const, { text: `**General files**\n${clip(names, 300)}\n-# in the personal space · ${space(general.bytes)}` }] : []),
        "line",
        { text: last ?? (picked.length ? `**Picked** · ${this.describe(this.picked(picked))}\n-# ${notes[0]}` : notes.map((note) => `-# ${note}`).join("\n")) },
      ],
    };
  }

  /** What there is to remove, and the button that removes all of it. */
  kinds() {
    const { trees, files, general } = this.#options.survey;
    return [
      { what: "trees" as const, label: "Remove worktrees", ...trees },
      { what: "files" as const, label: "Remove attachments", ...files },
      { what: "general" as const, label: "Remove general files", ...general },
    ].filter(({ names }) => names.length);
  }

  /** What the menu offers: whole projects first, then the largest things. */
  choices(): Option[] {
    const { general } = this.#options.survey;
    const single = [...this.#tasks("trees"), ...this.#tasks("files")].sort((a, b) => b.bytes - a.bytes);
    const groups = Map.groupBy(single, ({ what, project }) => `${what} ${project}`);
    const whole = [...groups.values()].filter((group) => group.length > 1).map((group) => {
      const { what, project } = group[0]!;
      const names = group.map(({ name }) => name);
      return { label: `All of ${this.#short(project)}`, detail: `${NOUNS[what](names.length)} · ${space(total(group))}`, what, names };
    });
    const things = single.map(({ what, name, project, bytes }) => ({
      label: this.#title(name),
      detail: `${what === "trees" ? "worktree" : "attachments"} ${space(bytes)} · ${this.#short(project)} · ${name}`,
      what,
      names: [name],
    }));
    const files = general.names.map((name) => ({ label: this.#options.redact(name).replace(/\s+/g, " ").trim() || "Unnamed", detail: "general file or folder", what: "general" as const, names: [name] }));
    return [...whole, ...things, ...files].slice(0, MAX_OPTIONS).map((option, n) => ({ ...option, value: String(n) }));
  }

  /** What these options of the menu stand for, each thing once. */
  picked(values: string[]): Picked {
    const options = this.choices().filter(({ value }) => values.includes(value));
    const of = (kind: Leftover) => [...new Set(options.filter(({ what }) => what === kind).flatMap(({ names }) => names))];
    return { trees: of("trees"), files: of("files"), general: of("general") };
  }

  /** Such as "2 worktrees and 1 task's attachments, about 40 MB". The size of single general files isn't known. */
  describe(picked: Picked): string {
    const counts = { trees: picked.trees.length, files: picked.files.length, general: picked.general.length };
    const tasks = [...this.#tasks("trees"), ...this.#tasks("files")].filter(({ what, name }) => picked[what].includes(name));
    return `${inWords(counts, (what) => counts[what] > 0)}${tasks.length && !counts.general ? `, about ${space(total(tasks))}` : ""}`;
  }

  /** What stays and why, one text for each project, in about that many characters. */
  kept(kept: Survey["kept"], room = ROOM): string[] {
    const shown = kept.slice(0, MAX_KEPT);
    const why = new Map(shown.map((each) => [each.name, each.why]));
    const isTask = ({ name }: { name: string }) => !!this.#fact(name);
    const groups = this.#byProject(shown.filter(isTask).map(({ name }) => name), room, (id) => {
      const { treeBytes } = this.#fact(id)!;
      return [why.get(id)!, ...(treeBytes === undefined ? [] : [`worktree ${space(treeBytes)}`])];
    });
    // The rest are files or a whole space. They go first, so that they don't seem to belong to a project.
    const others = shown.filter((each) => !isTask(each)).map(({ name, why }) => `**${plain(clip(this.#options.redact(name), 60))}**\n-# ${why}`);
    return [...others, ...groups, ...(kept.length > MAX_KEPT ? [`-# And ${kept.length - MAX_KEPT} more`] : [])];
  }

  /** What was removed, and what stayed after all. */
  result({ removed, kept }: Cleaned, picked: Picked): ListCard {
    const done = inWords(removed, (what) => picked[what].length > 0);
    const rest = this.kinds().some(({ what, names }) => picked[what].length < names.length);
    const stays = this.kept(kept);
    return {
      tone: kept.length ? "yellow" : "green",
      parts: [
        { text: `🧹 **Removed ${done}**\n-# on ${plain(this.#options.host)}${rest ? " · for the rest, use `/cleanup` again" : ""}` },
        ...(stays.length ? ["line" as const, { text: ["**Kept**", ...stays].join("\n") }] : []),
      ],
    };
  }

  #fact(id: string) {
    return this.#options.survey.about.find((each) => each.id === id);
  }

  #tasks(what: "trees" | "files") {
    return this.#options.survey[what].names.map((name) => {
      const { project = "", treeBytes = 0, fileBytes = 0 } = this.#fact(name) ?? {};
      return { what, name, project, bytes: what === "trees" ? treeBytes : fileBytes };
    });
  }

  #short(project: string): string {
    return clip(this.#options.redact(project), 40);
  }

  /** What its thread is called, since a menu can't link to it. */
  #title(id: string): string {
    const task = this.#options.taskOf(id);
    if (!task) return `${this.#branch(id) ?? id} (thread deleted)`;
    return clip(this.#options.redact(task.title ?? task.prompt).replace(/\s+/g, " ").trim(), 90) || id;
  }

  #branch(id: string): string | undefined {
    const branch = this.#fact(id)?.branch;
    return branch && clip(this.#options.redact(branch).replaceAll("`", ""), 60);
  }

  /** Its thread, as in every other list, with the details below. */
  #entry(id: string, details: string[]): string {
    const task = this.#options.taskOf(id);
    const branch = this.#branch(id);
    const [name, facts] = task
      ? [`<#${threadOf(task)}>${task.review_of ? " · review" : ""}`, [...details, ...(branch ? [`\`${branch}\``] : [])]]
      : [`**${plain(branch ?? id)}**`, ["thread deleted", ...details]];
    return `${name}\n-# ${[...facts, `\`${id}\``].join(" · ")}`;
  }

  /** One text for each project. */
  #byProject(ids: string[], room: number, details: (id: string) => string[]): string[] {
    const groups: string[] = [];
    let left = room;
    let shown = 0;
    for (const [project, own] of [...Map.groupBy(ids, (id) => this.#fact(id)?.project ?? "")].slice(0, MAX_PROJECTS)) {
      const lines = [`**${plain(this.#short(project))}**`];
      left -= lines[0]!.length + 1;
      for (const id of own) {
        const entry = this.#entry(id, details(id));
        left -= entry.length + 1;
        if (left < 0) break;
        lines.push(entry);
        shown++;
      }
      if (lines.length > 1) groups.push(lines.join("\n"));
      if (left < 0) break;
    }
    return shown < ids.length ? [...groups, `-# And ${ids.length - shown} more`] : groups;
  }
}

/** The private answer to `/cleanup`: what stays on each Mac. What can go is asked in the channel. */
export function cleanupCard(hosts: { host: string; found?: { leftovers: Leftovers; kept: Survey["kept"] } }[]): ListCard {
  const shown = hosts.slice(0, MAX_PROJECTS);
  const room = Math.floor(3500 / shown.length);
  const asks = hosts.some(({ found }) => found?.leftovers.kinds().length);
  return {
    parts: [
      { text: `🧹 **Clean up**\n-# ${asks ? "I ask in the channel what to remove" : "There is nothing to remove"}` },
      ...shown.flatMap(({ host, found }): ListPart[] => {
        const name = `🖥️ **${plain(host)}**`;
        if (!found) return ["line", { text: `${name}\nDidn't answer. Try again in a moment.` }];
        const { leftovers, kept } = found;
        const stays = leftovers.kept(kept, room - 200);
        const summary = `${leftovers.kinds().length ? "Some of it can go" : "Nothing to remove"} · ${kept.length} kept`;
        return ["line", { text: [name, `-# ${summary}`, ...stays].join("\n") }];
      }),
    ],
  };
}

const total = (things: { bytes: number }[]) => things.reduce((sum, { bytes }) => sum + bytes, 0);

const NOUNS: Record<Leftover, (n: number) => string> = {
  trees: (n) => `${n} ${n === 1 ? "worktree" : "worktrees"}`,
  files: (n) => `${n} ${n === 1 ? "task's" : "tasks'"} attachments`,
  general: (n) => `${n} ${n === 1 ? "general file or folder" : "general files or folders"}`,
};

/** How many there are of each kind that matters. */
function inWords(counts: Record<Leftover, number>, matters: (what: Leftover) => boolean): string {
  const parts = (["trees", "files", "general"] as const).filter(matters).map((what) => NOUNS[what](counts[what]));
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "nothing");
}
