import { type PullState, type ReleaseAnswer } from "../protocol.ts";
import type { HubStore } from "../store/hub-store.ts";
import type { Entry, Notebook } from "./notebook.ts";

export interface AwaitedOptions {
  store: HubStore;
  notebook: Notebook;
  /** The connected Macs, with their projects. */
  hosts(): { name: string; projects: string[] }[];
  /** Each of these is undefined if the Mac doesn't say. */
  pulls(host: string, urls: string[]): Promise<PullState[] | undefined>;
  release(host: string, project: string): Promise<ReleaseAnswer | undefined>;
  mayAct(): boolean;
  /** Runs something that a move of the hub should wait for. */
  act(work: () => Promise<void>): Promise<void>;
  log(line: string): void;
  everyMs?: number | undefined;
}

/** Notices when what a commitment waits for has happened. It only writes that down, and `Attention` tells you. */
export class Awaited {
  readonly #options: AwaitedOptions;
  #timer: NodeJS.Timeout | undefined;
  #checking: Promise<void> | undefined;

  constructor(options: AwaitedOptions) {
    this.#options = options;
  }

  start(): void {
    this.#timer = setInterval(() => void this.check(), this.#options.everyMs ?? 10 * 60_000);
  }

  async close(): Promise<void> {
    clearInterval(this.#timer);
    await this.#checking;
  }

  /** What can't be checked now stays as it is until the next time. */
  check(): Promise<void> {
    if (!this.#options.mayAct()) return Promise.resolve();
    return (this.#checking ??= this.#options
      .act(async () => {
        const waiting = this.#options.notebook.entries().filter(({ state, wait }) => state === "open" && wait);
        await Promise.all([this.#pulls(waiting), this.#releases(waiting)]);
      })
      .catch(() => this.#options.log("could not check what commitments wait for"))
      .finally(() => (this.#checking = undefined)));
  }

  async #pulls(entries: Entry[]): Promise<void> {
    const { store, notebook, hosts, pulls, mayAct } = this.#options;
    const open: { entry: Entry; url: string }[] = [];
    for (const entry of entries) {
      if (entry.wait!.for !== "pull") continue;
      const task = entry.wait!.task ? store.get(entry.wait!.task) : undefined;
      const url = task?.pr ?? entry.wait!.url;
      if (task?.pr && task.pr_state === "merged") notebook.happened(entry, "was merged", Date.now());
      else if (url) {
        notebook.waitsOn(entry, { url }); // The task may be deleted before it is merged.
        open.push({ entry, url });
      } else if (!task) notebook.waitsOn(entry, { problem: "its task was deleted before it had a pull request" });
    }
    const left = new Set(open.map(({ url }) => url));
    for (const { name } of hosts()) {
      if (!left.size) return;
      const states = (await pulls(name, [...left])) ?? [];
      if (!mayAct()) return;
      for (const { url, ended, merged } of states) {
        if (!left.delete(url) || !ended) continue;
        // A Mac with an older Cortana doesn't say which of the two it was.
        const how = merged === undefined ? "was merged or closed" : merged ? "was merged" : "was closed without being merged";
        for (const { entry } of open.filter((each) => each.url === url)) notebook.happened(entry, how, ended);
      }
    }
  }

  async #releases(entries: Entry[]): Promise<void> {
    const { notebook, hosts, release, mayAct } = this.#options;
    const waiting = Map.groupBy(entries.filter(({ wait }) => wait!.for === "release"), ({ project }) => project!);
    await Promise.all([...waiting].map(async ([project, all]) => {
      let answer: ReleaseAnswer | undefined;
      for (const { name, projects } of hosts()) {
        if (!projects.includes(project)) continue;
        answer = (await release(name, project)) ?? answer;
        if (answer && !answer.problem) break; // Another Mac may have a better copy of the project.
      }
      if (!answer || !mayAct()) return;
      const { at, tag, problem } = answer;
      for (const entry of all) {
        if (at && at > entry.wait!.since) notebook.happened(entry, `${tag ? `${tag} ` : ""}was released`, at);
        else if (problem !== entry.wait!.problem) notebook.waitsOn(entry, { problem });
      }
    }));
  }
}
