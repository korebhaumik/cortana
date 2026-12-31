import { entersState, EndBehaviorType, joinVoiceChannel, VoiceConnectionStatus } from "@discordjs/voice";
import { ChannelType, Events, type Client, type Guild, type VoiceState } from "discord.js";
import { YOU_LEFT, type Call, type CallEvents, type Room } from "./chat.ts";
import { oggFile, Sentences } from "./speech.ts";

const CONNECT_MS = 20_000;
/** How long Cortana waits in a call for you. */
const ALONE_MS = 5 * 60_000;
/** How long Cortana waits before it follows you in or out, in case you only pass through or your connection drops. */
const FOLLOW_MS = 1500;
/** About 5 seconds of speech. Discord's encryption can fail for a moment when someone joins. */
const MAX_UNREADABLE = 250;

const simple = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The voice channel you mean: the one you named, or else the one you are in. */
export function pickRoom<R extends Room>(rooms: R[], wanted: string | undefined, yours: string | undefined): R | { problem: string } {
  const names = rooms.map(({ name }) => name).join(", ") || "none that I can see";
  if (!wanted?.trim()) {
    const room = rooms.find(({ id }) => id === yours);
    return room ?? { problem: `The user isn't in a voice channel I can join. Voice channels: ${names}.` };
  }
  const id = /\d{15,}/.exec(wanted)?.[0];
  const name = simple(wanted);
  const exact = rooms.filter((room) => room.id === id || (name && simple(room.name) === name));
  const found = exact.length ? exact : rooms.filter((room) => name && simple(room.name).includes(name));
  // Of two with the same name, you mean the one you are in.
  const room = found.length > 1 ? found.find(({ id }) => id === yours) : found[0];
  return room ?? { problem: `${found.length ? "Several voice channels match" : "There's no voice channel called"} "${wanted}". Voice channels: ${names}.` };
}

async function findRoom(guild: Guild, ownerId: string, wanted: string | undefined) {
  const rooms = [...(await guild.channels.fetch()).values()].filter((channel) => channel?.type === ChannelType.GuildVoice);
  return pickRoom(rooms, wanted, guild.voiceStates.cache.get(ownerId)?.channelId ?? undefined);
}

export async function findVoice(client: Client<true>, { guildId, ownerId }: { guildId: string; ownerId: string }, wanted?: string): Promise<Room | { problem: string }> {
  const room = await findRoom(await client.guilds.fetch(guildId), ownerId, wanted);
  return "problem" in room ? room : { id: room.id, name: room.name };
}

/** Decides when a call is over because you aren't there. */
export class Attendance {
  readonly #end: (why: string) => void;
  readonly #leaveMs: number;
  readonly #aloneMs: number;
  #here: string;
  #yours: string | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(here: string, yours: string | undefined, end: (why: string) => void, { leaveMs = FOLLOW_MS, aloneMs = ALONE_MS } = {}) {
    [this.#end, this.#leaveMs, this.#aloneMs] = [end, leaveMs, aloneMs];
    [this.#here, this.#yours] = [here, yours];
    this.moved(here);
  }

  /** The channel Cortana is in. */
  get here(): string {
    return this.#here;
  }

  /** You are in this channel now, or in none. */
  you(channel: string | undefined): void {
    const left = this.#yours === this.#here && channel !== this.#here;
    this.#yours = channel;
    if (channel === this.#here) this.stop();
    else if (left) this.#wait(this.#leaveMs, YOU_LEFT);
  }

  /** Someone dragged Cortana to this channel. */
  moved(here: string): void {
    this.#here = here;
    if (this.#yours === here) this.stop();
    else this.#wait(this.#aloneMs, "you didn't come");
  }

  stop(): void {
    clearTimeout(this.#timer);
  }

  #wait(ms: number, why: string): void {
    this.stop();
    this.#timer = setTimeout(() => this.#end(why), ms);
  }
}

/** Tells when someone has entered a voice channel and stayed for a moment. Being there already counts, too. */
export function watchArrivals(client: Client<true>, { guildId, ownerId }: { guildId: string; ownerId: string }, handler: (room: Room) => void, waitMs = FOLLOW_MS): void {
  let timer: NodeJS.Timeout | undefined;
  const arrived = ({ channel }: VoiceState) => {
    clearTimeout(timer); // You went on, or left again.
    if (channel?.type === ChannelType.GuildVoice) timer = setTimeout(() => handler({ id: channel.id, name: channel.name }), waitMs).unref();
  };
  client.on(Events.VoiceStateUpdate, (before, now) => {
    if (now.guild.id === guildId && now.id === ownerId && now.channelId !== before.channelId) arrived(now);
  });
  const already = client.guilds.cache.get(guildId)?.voiceStates.cache.get(ownerId);
  if (already) arrived(already);
}

/** Joins a voice channel and listens to one person. What others say is never decoded or kept. */
export async function joinCall(
  client: Client<true>,
  { guildId, ownerId }: { guildId: string; ownerId: string },
  wanted: string | undefined,
  events: CallEvents,
  log: (line: string) => void,
): Promise<Call | { problem: string }> {
  const guild = await client.guilds.fetch(guildId);
  const states = guild.voiceStates.cache;
  const room = await findRoom(guild, ownerId, wanted);
  if ("problem" in room) return room;
  if (!room.joinable) return { problem: `Discord doesn't let me into ${room.name}. The bot's role needs the View Channel and Connect permissions there, and the channel must have room.` };

  const connection = joinVoiceChannel({ guildId, channelId: room.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false, selfMute: true });
  connection.on("error", (error) => log(`voice: ${error.message}`));
  const leaveDiscord = () => {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  };
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, CONNECT_MS);
  } catch {
    leaveDiscord();
    return { problem: `Discord didn't connect me to ${room.name} in time. Try again in a moment.` };
  }

  let { name } = room;
  let over = false;
  let unreadable = 0;
  const sentences = new Sentences({
    done: (packets) => {
      // Someone whose account isn't known here counts as a person.
      const others = states.some(({ channelId, id, member }) => channelId === attendance.here && id !== ownerId && id !== client.user.id && !member?.user.bot);
      events.heard({ name: "speech.ogg", bytes: oggFile(packets) }, others);
    },
  });
  const end = (why?: string) => {
    if (over) return;
    over = true;
    attendance.stop();
    client.off(Events.VoiceStateUpdate, moved);
    sentences.finish(); // What you said last still counts.
    leaveDiscord();
    events.ended(why);
  };
  const attendance = new Attendance(room.id, states.get(ownerId)?.channelId ?? undefined, end);
  const moved = (_: VoiceState, now: VoiceState) => {
    if (now.guild.id !== guildId) return;
    if (now.id === client.user.id) {
      if (!now.channelId) return end("Discord disconnected me");
      if (now.channelId === attendance.here) return;
      name = now.channel?.name ?? name;
      attendance.moved(now.channelId);
    } else if (now.id === ownerId) attendance.you(now.channelId ?? undefined);
  };
  client.on(Events.VoiceStateUpdate, moved);
  let reconnecting = false;
  connection.on("stateChange", (_, { status }) => {
    if (over || reconnecting || status === VoiceConnectionStatus.Ready) return;
    reconnecting = true;
    entersState(connection, VoiceConnectionStatus.Ready, CONNECT_MS)
      .catch(() => end("the connection was lost"))
      .finally(() => (reconnecting = false));
  });

  const listen = () => {
    if (over) return;
    const stream = connection.receiver.subscribe(ownerId, { end: { behavior: EndBehaviorType.Manual } });
    stream.on("data", (packet: Buffer) => {
      unreadable = 0;
      sentences.add(packet);
    });
    // One packet that can't be decrypted ends the stream.
    stream.on("error", (error) => {
      if (++unreadable === 1) log(`voice: could not read a packet: ${error.message}`);
      if (unreadable >= MAX_UNREADABLE) end("I couldn't decode what you said");
    });
    stream.once("close", () => setImmediate(listen));
  };
  listen();
  return {
    get channel() {
      return name;
    },
    leave: () => end(),
  };
}
