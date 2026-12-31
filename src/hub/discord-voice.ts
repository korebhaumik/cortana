import { entersState, EndBehaviorType, joinVoiceChannel, VoiceConnectionStatus } from "@discordjs/voice";
import { ChannelType, Events, type Client, type VoiceState } from "discord.js";
import type { Call, CallEvents } from "./chat.ts";
import { oggFile, Sentences } from "./speech.ts";

const CONNECT_MS = 20_000;
/** How long Cortana waits in a call for you. */
const ALONE_MS = 5 * 60_000;
/** About 5 seconds of speech. Discord's encryption can fail for a moment when someone joins. */
const MAX_UNREADABLE = 250;

export interface Room {
  id: string;
  name: string;
}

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
  const rooms = [...(await guild.channels.fetch()).values()].filter((channel) => channel?.type === ChannelType.GuildVoice);
  const room = pickRoom(rooms, wanted, states.get(ownerId)?.channelId ?? undefined);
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

  let here = room.id;
  let { name } = room;
  let over = false;
  let unreadable = 0;
  let alone: NodeJS.Timeout | undefined;
  const sentences = new Sentences({
    done: (packets) => {
      // Someone whose account isn't known here counts as a person.
      const others = states.some(({ channelId, id, member }) => channelId === here && id !== ownerId && id !== client.user.id && !member?.user.bot);
      events.heard({ name: "speech.ogg", bytes: oggFile(packets) }, others);
    },
  });
  const end = (why?: string) => {
    if (over) return;
    over = true;
    clearTimeout(alone);
    client.off(Events.VoiceStateUpdate, moved);
    sentences.finish(); // What you said last still counts.
    leaveDiscord();
    events.ended(why);
  };
  const waitForOwner = () => {
    clearTimeout(alone);
    if (states.get(ownerId)?.channelId !== here) alone = setTimeout(() => end("you didn't come"), ALONE_MS);
  };
  const moved = (before: VoiceState, now: VoiceState) => {
    if (now.guild.id !== guildId) return;
    if (now.id === client.user.id) {
      if (!now.channelId) return end("Discord disconnected me");
      if (now.channelId === here) return;
      name = now.channel?.name ?? name;
      here = now.channelId; // Someone dragged Cortana to another channel.
      waitForOwner();
    } else if (now.id === ownerId && before.channelId !== now.channelId) {
      if (now.channelId === here) clearTimeout(alone);
      else if (before.channelId === here) end("you left");
    }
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
  waitForOwner();
  return {
    get channel() {
      return name;
    },
    leave: () => end(),
  };
}
