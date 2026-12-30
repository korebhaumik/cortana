import { ChannelType, REST, Routes, SnowflakeUtil } from "discord.js";
import type { DiscordPlace } from "../config.ts";
import type { Board, Note } from "./lease.ts";

const NAME = "cortana-hub";
/** Doesn't notify anyone. */
const SILENT = 1 << 12;

/** Keeps the hubs' claims in a thread of Cortana's channel. Works without signing the bot in. */
export class DiscordBoard implements Board {
  readonly #rest: REST;
  readonly #place: DiscordPlace;
  #me: Promise<string> | undefined;
  #thread: string | undefined;

  constructor(token: string, place: DiscordPlace, rest = new REST({ timeout: 10_000, retries: 1 })) {
    this.#rest = rest.setToken(token);
    this.#place = place;
  }

  async read(): Promise<Note[]> {
    this.#thread ??= await this.#find();
    if (!this.#thread) return [];
    try {
      const me = await this.#whoAmI();
      const messages = (await this.#rest.get(Routes.channelMessages(this.#thread), { query: new URLSearchParams({ limit: "50" }) })) as {
        id: string;
        content: string;
        author: { id: string };
      }[];
      return messages
        .filter(({ author }) => author.id === me)
        .map(({ id, content }) => ({ id, text: content, at: SnowflakeUtil.timestampFrom(id) }))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    } catch (error) {
      if (!isGone(error)) throw error;
      this.#thread = undefined; // You deleted it.
      return [];
    }
  }

  async post(text: string): Promise<string> {
    this.#thread = (await this.#find()) ?? (await this.#create());
    const { id } = (await this.#rest.post(Routes.channelMessages(this.#thread), {
      body: { content: text, flags: SILENT, allowed_mentions: { parse: [] } },
    })) as { id: string };
    return id;
  }

  async edit(id: string, text: string): Promise<boolean> {
    if (!this.#thread) return false;
    try {
      await this.#rest.patch(Routes.channelMessage(this.#thread, id), { body: { content: text } });
      return true;
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    if (this.#thread) await this.#rest.delete(Routes.channelMessage(this.#thread, id));
  }

  #whoAmI(): Promise<string> {
    this.#me ??= this.#rest.get(Routes.user()).then((user) => (user as { id: string }).id);
    this.#me.catch(() => (this.#me = undefined));
    return this.#me;
  }

  /** The oldest one, so that two hubs which each made a thread still end up in the same. */
  async #find(): Promise<string | undefined> {
    const me = await this.#whoAmI();
    const { threads } = (await this.#rest.get(Routes.guildActiveThreads(this.#place.guildId))) as {
      threads: { id: string; name: string; parent_id: string; owner_id: string }[];
    };
    return threads
      .filter((thread) => thread.name === NAME && thread.parent_id === this.#place.channelId && thread.owner_id === me)
      .map(({ id }) => id)
      .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))[0];
  }

  async #create(): Promise<string> {
    const { id } = (await this.#rest.post(Routes.threads(this.#place.channelId), {
      body: { name: NAME, type: ChannelType.PublicThread, auto_archive_duration: 10_080 },
    })) as { id: string };
    return (await this.#find()) ?? id;
  }
}

const isGone = (error: unknown) => (error as { status?: number }).status === 404;
