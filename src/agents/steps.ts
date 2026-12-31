import type * as acp from "@agentclientprotocol/sdk";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

type Step = Partial<Pick<acp.ToolCall, "title" | "kind" | "locations" | "rawInput">>;

/** What agents call a command before they have said which one it is. */
const UNNAMED = /^(?:terminal|bash|shell|run command)?$/i;

/** Paths that lead out of a folder: absolute, in the home folder, or upwards. */
const QUOTED_OUTSIDE = /(["'])(?:~|\$HOME|\/|\.\.\/)[^"'\n]*\1/g;
const OUTSIDE = /(^|[\s"'=(<>;|&])(?!\/dev\/null\b)(?:~|\$HOME|\/|(?:[^\s"'=(<>;|&]*\/)?\.\.(?=[\s/]|$))(?:\\.|[^\s"'`;|&)<>])*/g;

/** Says in a few words what an agent is doing, from what it reports about each step. */
export class Steps {
  readonly #roots: string[];
  readonly #open = new Map<string, Step>();
  #last = "";

  constructor(root: string) {
    let real = root;
    try {
      real = realpathSync(root);
    } catch {
      // Then the agent can't know it by another name either.
    }
    this.#roots = [...new Set([root, real])].sort((a, b) => b.length - a.length);
  }

  /** The new description, if this update changes it. Claude often fills in the details later. */
  read(update: acp.SessionUpdate): string | undefined {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return undefined;
    const { toolCallId: id, title, kind, locations, rawInput } = update;
    const known = this.#open.get(id);
    if (update.sessionUpdate === "tool_call_update") {
      if (!known) return undefined;
      if (update.status === "completed" || update.status === "failed") {
        this.#open.delete(id);
        return undefined;
      }
    }
    const before = known && this.#describe(known);
    const step: Step = {
      title: title ?? known?.title,
      kind: kind ?? known?.kind,
      locations: locations ?? known?.locations,
      rawInput: rawInput ?? known?.rawInput,
    };
    this.#open.set(id, step);
    const text = this.#describe(step);
    if (text === before || text === this.#last) return undefined;
    return (this.#last = text);
  }

  #describe({ title = "", kind, locations, rawInput }: Step): string {
    const file = this.#files(locations?.map(({ path }) => path) ?? []);
    switch (kind) {
      case "read":
        return `📖 Reading ${file ?? "files"}`;
      case "edit":
        return `✏️ Editing ${file ?? "files"}`;
      case "delete":
        return `🗑️ Deleting ${file ?? "files"}`;
      case "move":
        return `📦 Moving ${file ?? "files"}`;
      case "search":
        return "🔎 Searching files";
      case "fetch":
        return "🌐 Looking on the web";
      case "think":
        return "💭 Thinking";
      case "execute": {
        const given = (rawInput as { command?: unknown } | null | undefined)?.command;
        const command = this.#within(typeof given === "string" ? given : title).replace(/^cd \.\s*(?:&&|;)\s*/, "");
        // The hub shortens it, once it has hidden any keys.
        return UNNAMED.test(command) ? "💻 Running a command" : `💻 Running \`${command.replaceAll("`", "'")}\``;
      }
      default: {
        if (file) return `📄 Working on ${file}`;
        const shown = this.#within(title);
        return !shown ? "Working" : shown.split("…").length > title.split("…").length ? "📄 Working on a file" : shown;
      }
    }
  }

  /** Names files of the project only. */
  #files(paths: string[]): string | undefined {
    if (!paths.length) return undefined;
    const inside = paths.map((path) => this.#inside(path)).find((path) => path !== undefined);
    const more = paths.length - 1;
    return `${inside ? `\`${inside.replaceAll("`", "'")}\`` : "a file"}${more ? ` and ${more} more` : ""}`;
  }

  #inside(path: string): string | undefined {
    for (const root of this.#roots) {
      const short = relative(root, isAbsolute(path) ? path : resolve(root, path));
      if (short && short !== ".." && !short.startsWith(`..${sep}`)) return short;
    }
    return undefined;
  }

  /** The text with the project's paths shortened, and all others left out. */
  #within(text: string): string {
    let short = text;
    for (const root of this.#roots) short = short.replaceAll(`${root}/`, "").replace(new RegExp(`${root.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w.-])`, "g"), ".");
    return short.replace(QUOTED_OUTSIDE, "…").replace(OUTSIDE, "$1…").trim();
  }
}
