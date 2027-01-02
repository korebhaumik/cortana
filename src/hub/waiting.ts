import type { PullState } from "../protocol.ts";
import { threadOf, type HubStore, type HubTask } from "../store/hub-store.ts";
import { CLEAR, type ListCard, type ListPart } from "./chat.ts";
import { ago, iconOf, planReady } from "./relay.ts";
import { clip, plain } from "./text.ts";
import { clock } from "./times.ts";

const HOUR = 3_600_000;
/** More than this in one group is only counted. */
const MAX_SHOWN = 10;
/** Discord allows 40 parts in a card, and each button takes 3. The rest come without one. */
const MAX_BUTTONS = 7;
const MAX_PLAIN = 10;
/** A brief has more to show than this list. */
const MAX_BRIEF = 5;

export interface WaitingOptions {
  store: HubStore;
  /** What became of pull requests that a host opened. Undefined if it doesn't say. */
  pulls(host: string, urls: string[]): Promise<PullState[] | undefined>;
  alert(text: string, notify?: boolean): Promise<void>;
  /** A regular brief shows the list anyway, so only questions need a reminder. */
  hasBrief?(): boolean;
  redact(text: string): string;
  mayAct(): boolean;
  /** Runs something that a move of the hub should wait for. */
  act(work: () => Promise<void>): Promise<void>;
  log(line: string): void;
  /** How often to look for what has waited too long, and how long that is. */
  everyMs?: number | undefined;
  questionMs?: number | undefined;
  restMs?: number | undefined;
}

type Kind = "question" | "plan" | "broken" | "pull" | "finished";

const GROUPS: Record<Kind, string> = {
  question: "❓ **Questions**",
  plan: "📝 **Plans that need your go-ahead**",
  broken: "⚠️ **Failed or interrupted**",
  pull: "🔀 **Draft pull requests**",
  finished: "📬 **Finished**",
};

const HAPPENED: Record<Kind, string> = { question: "asked", plan: "plan ready", broken: "ended", pull: "finished", finished: "finished" };

/** What can't go on without you, and apart from that the finished work that stays open until you go on with it, merge it, archive it or clear it. */
export class Waiting {
  readonly #options: WaitingOptions;
  #timer: NodeJS.Timeout | undefined;
  #checking: Promise<void> | undefined;

  constructor(options: WaitingOptions) {
    this.#options = options;
  }

  start(): void {
    this.#timer = setInterval(() => this.#check(), this.#options.everyMs ?? 10 * 60_000);
  }

  async close(): Promise<void> {
    clearInterval(this.#timer);
    await this.#checking;
  }

  /** Takes what you merged or closed on GitHub off the list. */
  async refresh(): Promise<void> {
    await this.#settle(this.#options.store.waitingOnYou());
  }

  /** In plain text, for Cortana to read. */
  async list(): Promise<string> {
    const { tasks, unsure } = await this.#settle(this.#options.store.waitingOnYou());
    if (!tasks.length) return "Nothing is waiting on you.";
    const { blocked, open } = split(tasks);
    return [
      waitingTitle(blocked),
      ...(blocked.length ? [this.#show(blocked)] : []),
      ...(open.length ? [openTitle(open), this.#show(open)] : []),
      ...(unsure.size ? ["I couldn't check every pull request, so some may already be merged or closed."] : []),
      "Reply in a thread to go on with it. To take something off this list, use `/waiting clear`.",
    ].join("\n");
  }

  /** The same list, with a button for each task. */
  async card(): Promise<ListCard> {
    const { tasks, unsure } = await this.#settle(this.#options.store.waitingOnYou());
    if (!tasks.length) return { parts: [{ text: "Nothing is waiting on you." }] };
    const { blocked, open } = split(tasks);
    const firstOpen = (Object.keys(GROUPS) as Kind[]).find((kind) => open.some((task) => kindOf(task) === kind));
    let [buttons, plainly] = [MAX_BUTTONS, MAX_PLAIN];
    const groups = (Object.keys(GROUPS) as Kind[]).flatMap((kind): ListPart[] => {
      const group = tasks.filter((task) => kindOf(task) === kind);
      if (!group.length) return [];
      const first = group.slice(0, buttons);
      const rest = group.slice(first.length, first.length + plainly);
      const more = group.length - first.length - rest.length;
      buttons -= first.length;
      plainly -= rest.length;
      const others = [...rest.map((task) => `- ${this.#entry(task, kind, " · ")}`), ...(more ? [`- and ${more} more`] : [])];
      return [
        "line",
        // In one text, since the card has no parts to spare.
        { text: kind === firstOpen ? `${openTitle(open)}\n${GROUPS[kind]}` : GROUPS[kind] },
        ...first.map((task): ListPart => ({
          text: this.#entry(task, kind, "\n-# "),
          button: opens(kind) ? { label: "Open", threadId: threadOf(task) } : { label: "Clear", id: `${CLEAR}${task.id}:${task.waits}` },
        })),
        ...(others.length ? [{ text: others.join("\n") }] : []),
      ];
    });
    const notes = [
      ...(unsure.size ? ["I couldn't check every pull request, so some may already be merged or closed."] : []),
      "Reply in a thread to go on with it. `/waiting clear` takes several off this list at once.",
    ];
    return { parts: [{ text: waitingTitle(blocked) }, ...groups, "line", { text: notes.map((note) => `-# ${note}`).join("\n") }] };
  }

  /** The few that matter most: what an agent or a plan waits for, then what failed, then what is still open. `any` is whether something can't go on without you. */
  async forBrief(now = Date.now()): Promise<{ parts: ListPart[]; any: boolean }> {
    const { tasks, unsure } = await this.#settle(this.#options.store.waitingOnYou());
    if (!tasks.length) return { parts: [{ text: "✅ Nothing is waiting on you." }], any: false };
    const { blocked, open } = split(tasks);
    const first = [...blocked.filter((task) => opens(kindOf(task))), ...blocked.filter((task) => !opens(kindOf(task)))].slice(0, MAX_BRIEF);
    const rest = open.slice(0, MAX_BRIEF - first.length);
    const more = tasks.length - first.length - rest.length;
    const entry = (task: HubTask): ListPart => {
      const facts = [plain(clip(task.project, 40)), `${HAPPENED[kindOf(task)]} ${clock(task.waits!, now)}`, ...(kindOf(task) === "pull" ? [`[Pull request](<${task.pr}>)`] : [])];
      return { text: `${iconOf(task)} **${plain(clip(this.#options.redact(task.title ?? task.prompt), 80))}**\n-# ${facts.join(" · ")}`, button: { label: "Open", threadId: threadOf(task) } };
    };
    const notes = [
      ...(more ? [`And ${more} more in \`/waiting\`.`] : []),
      ...(unsure.size ? ["I couldn't check every pull request, so some may already be merged or closed."] : []),
    ];
    return {
      any: blocked.length > 0,
      parts: [
        { text: blocked.length ? waitingTitle(blocked) : "✅ Nothing is waiting on you." },
        ...first.map(entry),
        ...(open.length ? ["line" as const, { text: openTitle(open) }, ...rest.map(entry)] : []),
        ...(notes.length ? [{ text: notes.map((note) => `-# ${note}`).join("\n") }] : []),
      ],
    };
  }

  /** Clears what a button was made for, unless something new has happened since. */
  press(data: string): Promise<ListCard> {
    const [id, waits] = data.split(":");
    const task = this.#options.store.waitingOnYou().find((each) => each.id === id && String(each.waits) === waits);
    if (task && !task.question) this.#options.store.stopWaiting(task.id, task.waits!);
    return this.card();
  }

  /** Takes task IDs, or "all". A question stays, because its agent is still waiting. */
  clear(ids: string[]): string {
    const { store } = this.#options;
    const wanted = ids.map((id) => id.trim().toLowerCase()).filter(Boolean);
    const all = wanted.includes("all");
    const known = store.waitingOnYou();
    const cleared: string[] = [];
    const problems: string[] = [];
    for (const id of all ? known.map((task) => task.id) : new Set(wanted)) {
      const task = known.find((each) => each.id === id);
      if (!task) problems.push(`\`${id.replaceAll("`", "")}\` isn't on the list.`);
      else if (task.question) problems.push(`\`${id}\` needs an answer in <#${threadOf(task)}>. Press **Dismiss** there if you don't want to give one.`);
      else {
        store.stopWaiting(id, task.waits!);
        cleared.push(`\`${id}\``);
      }
    }
    return [...(cleared.length ? [`Took ${cleared.join(", ")} off the list.`] : []), ...problems].join("\n") || "Nothing is waiting on you.";
  }

  #check(): void {
    if (this.#checking || !this.#options.mayAct()) return;
    this.#checking = this.#options
      .act(() => this.#nudge())
      .catch((error: unknown) => this.#options.log(`could not say what is waiting: ${error instanceof Error ? error.message : "unknown error"}`)) // Tried again next time.
      .finally(() => (this.#checking = undefined));
  }

  /** Says once that something has waited for long. An agent can do nothing without its answer, so that pings you. */
  async #nudge(): Promise<void> {
    const { store, alert, mayAct, questionMs = 2 * HOUR, restMs = 48 * HOUR } = this.#options;
    const isOld = (task: HubTask) => !task.nudged && Date.now() - task.waits! >= (task.question ? questionMs : restMs);
    const questions = store.waitingOnYou().filter((task) => task.question && isOld(task));
    if (questions.length) {
      await alert(`⏳ Still waiting for your answer:\n${this.#show(questions, false)}`, true);
      for (const { id } of questions) store.setNudged(id);
    }
    // All of them, since the inbox shows pull requests from the start.
    const { tasks, unsure } = await this.#settle(store.waitingOnYou());
    if (this.#options.hasBrief?.()) return;
    const rest = tasks.filter((task) => !task.question && isOld(task) && !unsure.has(task.id)); // It may be merged. Its Mac can say so later.
    if (!rest.length || !mayAct()) return;
    const { blocked, open } = split(rest);
    const lines = [
      ...(blocked.length ? ["⏳ These have been waiting on you for a while:", this.#show(blocked)] : []),
      ...(open.length ? ["📬 These sessions finished a while ago and are still open:", this.#show(open)] : []),
      "To take one off the list, use `/waiting clear`.",
    ];
    await alert(lines.join("\n"));
    for (const { id } of rest) store.setNudged(id);
  }

  /** Drops tasks whose pull request you merged or closed. Those that couldn't be checked are `unsure`. */
  async #settle(tasks: HubTask[]): Promise<{ tasks: HubTask[]; unsure: Set<string> }> {
    const { store, pulls, mayAct } = this.#options;
    const open = tasks.filter((task) => task.pr && !task.question);
    const states = new Map<string, PullState>();
    await Promise.all(
      [...new Set(open.map(({ host }) => host))].map(async (host) => {
        const urls = open.filter((task) => task.host === host).map(({ pr }) => pr!);
        for (const state of (await pulls(host, urls)) ?? []) states.set(state.url, state);
      }),
    );
    const unsure = new Set<string>();
    for (const { id, pr, waits } of open) {
      const state = states.get(pr!);
      if (!state) unsure.add(id);
      // What it did after that was never published, so it still needs you.
      else if (state.ended && state.ended >= waits! && mayAct()) store.stopWaiting(id, waits!);
    }
    // Something may have changed while GitHub was asked.
    const now = new Map(store.waitingOnYou().map((task) => [task.id, task]));
    const left = tasks.flatMap(({ id }) => now.get(id) ?? []);
    return { tasks: left.map((task) => (states.get(task.pr ?? "")?.ended ? { ...task, pr: null } : task)), unsure };
  }

  #show(tasks: HubTask[], titled = true): string {
    return (Object.keys(GROUPS) as Kind[])
      .flatMap((kind) => {
        const group = tasks.filter((task) => kindOf(task) === kind);
        if (!group.length) return [];
        const more = group.length - MAX_SHOWN;
        return [...(titled ? [GROUPS[kind]] : []), ...group.slice(0, MAX_SHOWN).map((task) => this.#line(task)), ...(more > 0 ? [`- and ${more} more`] : [])];
      })
      .join("\n");
  }

  /** Discord shows a thread by its title, but not on a line whose button already leads there. */
  #entry(task: HubTask, kind: Kind, between: string): string {
    const title = opens(kind) && between.startsWith("\n") ? `**${plain(clip(this.#options.redact(task.title ?? task.prompt), 80))}**` : `<#${threadOf(task)}>`;
    const facts = [plain(clip(task.project, 40)), `\`${task.id}\``, ...(kind === "pull" ? [`[Pull request](<${task.pr}>)`] : []), ago(task.waits!)];
    return `${title}${between}${facts.join(" · ")}`;
  }

  #line(task: HubTask): string {
    return [
      `- \`${task.id}\` ${plain(clip(this.#options.redact(task.prompt), 80))}`,
      `<#${threadOf(task)}>`,
      ...(task.pr && !task.question ? [`<${task.pr}>`] : []),
      `<t:${Math.round(task.waits! / 1000)}:R>`,
    ].join(" · ");
  }
}

/** These need an answer, not a tidy-up. */
const opens = (kind: Kind) => kind === "question" || kind === "plan";

/** These can't go on without you. Other finished work is only still open. */
const blocks = (kind: Kind) => opens(kind) || kind === "broken";

const split = (tasks: HubTask[]) => ({
  blocked: tasks.filter((task) => blocks(kindOf(task))),
  open: tasks.filter((task) => !blocks(kindOf(task))),
});

const waitingTitle = (blocked: HubTask[]) => (blocked.length ? `**Waiting on you: ${blocked.length}**` : "Nothing is waiting on you.");
const openTitle = (open: HubTask[]) => `**Open sessions: ${open.length}**`;

function kindOf({ question, state, pr, planning }: HubTask): Kind {
  if (question) return "question";
  if (planReady({ state, planning })) return "plan";
  if (state !== "done") return "broken";
  return pr ? "pull" : "finished";
}
