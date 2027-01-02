import { createHash } from "node:crypto";
import { privateChannels, type DiscordPlace } from "../config.ts";
import { threadOf, type HubStore } from "../store/hub-store.ts";
import type { Attention } from "./attention.ts";
import type { Chat, ListCard, StatusCard } from "./chat.ts";
import type { Entry, Notebook } from "./notebook.ts";
import { clip, plain } from "./text.ts";
import { clock } from "./times.ts";

interface Post {
  channel: string;
  message: string;
  thread?: string;
  version: string;
  /** Threads the goal had before its channel was changed. */
  former?: { channel: string; thread: string }[];
  /** Where it went, for an old post that still has to say so. */
  movedTo?: string;
}
interface Options {
  chat: Chat;
  owner: DiscordPlace;
  store: HubStore;
  notebook: Notebook;
  attention: Attention;
  mayAct(): boolean;
  log?(line: string): void;
}

/** A goal whose thread can't be opened is tried again after this, not at every sync. */
const RETRY_MS = 5 * 60_000;

const versionOf = (card: ListCard | StatusCard) => createHash("sha256").update(JSON.stringify(card)).digest("hex");

/** Discord posts are views of hub state. Never infer permission to act from their contents. */
export class Channels {
  readonly #options: Options;
  readonly #posts: Record<string, Post>;
  readonly #suggestions: { key: string; channel: string; message: string }[];
  readonly #private: string[];
  /** When a goal's thread last couldn't be opened. */
  readonly #failed = new Map<string, number>();

  constructor(options: Options) {
    this.#options = options;
    this.#private = privateChannels(options.owner);
    this.#suggestions = JSON.parse(options.store.setting("suggestions") ?? "[]");
    this.#posts = JSON.parse(options.store.setting("channel posts") ?? "{}");
  }

  #goal(channel: string): string | undefined {
    const { owner } = this.#options;
    return Object.entries(this.#posts).find(([, post]) =>
      (post.channel === (owner.goalsChannelId ?? owner.channelId) && post.thread === channel) ||
      post.former?.some((old) => old.thread === channel && this.#private.includes(old.channel)))?.[0];
  }

  accepts(channel: string): boolean {
    return this.#private.includes(channel) || !!this.#goal(channel);
  }

  async suggest(card: ListCard, key: string): Promise<void> {
    const { chat, owner, store, mayAct } = this.#options;
    if (!mayAct()) return;
    const channel = owner.insightsChannelId ?? owner.channelId;
    const message = await chat.postList(card, channel);
    if (!mayAct()) return;
    this.#suggestions.unshift({ key, channel, message });
    this.#suggestions.splice(20);
    store.set("suggestions", JSON.stringify(this.#suggestions));
  }

  context(): string[] {
    const decisions = this.#options.attention.decisions();
    const recent = this.#suggestions.flatMap(({ key }) => decisions.find((item) => item.key === key) ?? []).slice(0, 3);
    return [
      ...recent.map((item) => `Recent suggestion (context only): ${item.text}`),
      ...decisions.slice(0, 5).map((item) => `Pending ${item.topic}: ${item.task ?? item.text}`),
    ];
  }

  reference(channel: string, message?: string): string | undefined {
    const goal = this.#goal(channel);
    const suggestion = this.#suggestions.find((post) => post.channel === channel && post.message === message);
    const key = goal ?? suggestion?.key ?? Object.entries(this.#posts).find(([, post]) => post.channel === channel && post.message === message)?.[0];
    if (!key) return;
    if (key.startsWith("goal:")) return this.#options.notebook.apply({ action: "list", id: key.slice(5) });
    const decision = this.#options.attention.decisions().find((item) => item.key === key);
    return decision?.task ? `${decision.topic} for task ${decision.task}` : decision?.text ?? "This decision changed or closed. Check its current state first.";
  }

  #goalCard(entry: Entry): StatusCard {
    const task = entry.task && this.#options.store.get(entry.task);
    const progress = task ? `<#${threadOf(task)}> · ${task.question ? "needs an answer" : task.state}` : entry.task ? "Linked task unavailable" : "";
    const next = entry.next ? `**Next** · ${plain(entry.next)}` : "Choose the next milestone in this thread or in Arena.";
    return {
      tone: entry.state === "done" ? "green" : entry.state === "paused" ? "gray" : "blue",
      head: `🎯 **${plain(entry.text)}**`,
      body: [entry.project && plain(entry.project), ...(entry.milestones ?? []).map((step) => `✓ ${plain(step)}`), progress, entry.state !== "done" && next, entry.due && `Due ${clock(entry.due)}`].filter(Boolean).join("\n") || "Goal completed.",
      foot: `${entry.state} · \`${entry.id}\``,
      buttons: [],
    };
  }

  /** Keeps the old post until it was closed, which the next sync does. */
  #leave(old: Post | undefined, movedTo: string): void {
    if (old) this.#posts["old:" + old.message] = { channel: old.channel, message: old.message, thread: old.thread, version: old.version, movedTo };
  }

  async sync(now = Date.now()): Promise<void> {
    const { owner, chat, store, attention, notebook, mayAct, log } = this.#options;
    if (!mayAct()) return;
    const goals = notebook.entries().filter((entry) => entry.kind === "goal");
    const inbox = attention.decisions().filter((item) => ["commitment", "plan", "question", "pull"].includes(item.topic));
    const live = new Set([...goals.map(({ id }) => "goal:" + id), ...inbox.map(({ key }) => key)]);
    const save = () => {
      if (mayAct()) store.set("channel posts", JSON.stringify(this.#posts));
    };
    // Retire old buttons first, even when the change came from a different channel or Mac.
    for (const [key, post] of Object.entries(this.#posts)) {
      if (!mayAct()) return;
      if (live.has(key)) continue;
      try {
        const moved = post.movedTo && `Moved to <#${post.movedTo}>.`;
        if (post.thread) await chat.editStatus(post.message, { tone: "gray", head: "Former goal", body: moved || "Removed from the notebook.", foot: moved ? "Moved" : "Closed", buttons: [] }, post.channel);
        else await chat.editList(post.message, { parts: [{ text: moved || "No longer pending." }] }, post.channel);
        delete this.#posts[key];
        save();
      } catch (error) {
        // Cortana may have no access to a channel that isn't configured any more, so that is tried once.
        if (!this.#private.includes(post.channel)) delete this.#posts[key];
        if (!this.#missing(error, key)) log?.("could not close a channel post");
        if (!this.#posts[key]) save();
      }
    }
    for (const entry of goals) {
      if (!mayAct()) return;
      const key = "goal:" + entry.id;
      const channel = owner.goalsChannelId ?? owner.channelId;
      const post = this.#posts[key];
      const card = this.#goalCard(entry);
      const version = versionOf(card);
      try {
        if (!post || post.channel !== channel) {
          if (now - (this.#failed.get(key) ?? -Infinity) < RETRY_MS) continue;
          this.#failed.set(key, now);
          const { threadId, messageId } = await chat.openThread(clip(entry.text, 90), card, channel);
          this.#failed.delete(key);
          const former = [...(post?.former ?? []), ...(post?.thread ? [{ channel: post.channel, thread: post.thread }] : [])];
          this.#posts[key] = { channel, message: messageId, thread: threadId, version, ...(former.length ? { former } : {}) };
          this.#leave(post, threadId);
        } else if (post.version !== version) {
          await chat.editStatus(post.message, card, channel);
          post.version = version;
        } else continue;
        save();
      } catch (error) {
        if (!this.#missing(error, key)) log?.("could not update a goal post");
        else save();
      }
    }
    for (const { key, card } of inbox) {
      if (!mayAct()) return;
      const channel = owner.inboxChannelId ?? owner.channelId;
      const post = this.#posts[key];
      const version = versionOf(card);
      try {
        if (!post || post.channel !== channel) {
          const message = await chat.postList(card, channel);
          this.#posts[key] = { channel, message, version };
          this.#leave(post, channel);
        } else if (post.version !== version) {
          await chat.editList(post.message, card, channel);
          post.version = version;
        } else continue;
        save();
      } catch (error) {
        if (!this.#missing(error, key)) log?.("could not update an inbox post");
        else save();
      }
    }
  }

  // A deleted message can be replaced. A temporary Discord error must not create a duplicate.
  #missing(error: unknown, key: string): boolean {
    if ((error as { code?: number })?.code !== 10008) return false;
    delete this.#posts[key];
    return true;
  }
}
