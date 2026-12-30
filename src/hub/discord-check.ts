import { PermissionFlagsBits, PermissionsBitField, REST, Routes } from "discord.js";
import type { DiscordPlace } from "../config.ts";
import type { Finding } from "../doctor.ts";

const NEEDED = ["ViewChannel", "SendMessages", "CreatePublicThreads", "SendMessagesInThreads", "ReadMessageHistory", "AttachFiles"] as const;
/** Set when Message Content Intent is on, for large and for small bots. */
const MESSAGE_CONTENT = (1 << 18) | (1 << 19);

interface Overwrite {
  id: string;
  allow: string;
  deny: string;
}

/** What a bot may do in a channel, by Discord's rules. */
export function permissionsIn(guildId: string, botId: string, bot: string[], roles: { id: string; permissions: string }[], overwrites: Overwrite[] = []): bigint {
  const own = roles.filter(({ id }) => id === guildId || bot.includes(id));
  let allowed = own.reduce((all, { permissions }) => all | BigInt(permissions), 0n);
  if (allowed & PermissionFlagsBits.Administrator) return PermissionsBitField.All;
  const apply = (some: Overwrite[]) => {
    const deny = some.reduce((all, o) => all | BigInt(o.deny), 0n);
    const allow = some.reduce((all, o) => all | BigInt(o.allow), 0n);
    allowed = (allowed & ~deny) | allow;
  };
  apply(overwrites.filter(({ id }) => id === guildId));
  apply(overwrites.filter(({ id }) => id !== guildId && bot.includes(id)));
  apply(overwrites.filter(({ id }) => id === botId));
  return allowed;
}

/** Looks at the bot's setup without signing it in, so it doesn't disturb a running hub. */
export async function checkDiscord(token: string, { guildId, channelId }: DiscordPlace, rest = new REST({ timeout: 15_000, retries: 1 })): Promise<Finding[]> {
  rest.setToken(token);
  const status = (error: unknown) => (error as { status?: number }).status;
  let app: { flags?: number };
  let me: { id: string; username: string };
  try {
    [app, me] = (await Promise.all([rest.get(Routes.currentApplication()), rest.get(Routes.user())])) as [typeof app, typeof me];
  } catch (error) {
    if (status(error) === 401) return [{ level: "bad", text: "Discord refuses the bot token. Reset it in the Developer Portal, then run: cortana discord" }];
    return [{ level: "bad", text: "Can't reach Discord. Is this Mac online?" }];
  }
  const findings: Finding[] = [{ level: "ok", text: `Discord accepts the bot ${me.username}` }];
  if (!((app.flags ?? 0) & MESSAGE_CONTENT)) {
    findings.push({ level: "bad", text: "Message Content Intent is off. Turn it on in the Developer Portal, on the Bot page" });
  }
  try {
    const [channel, roles, member] = (await Promise.all([
      rest.get(Routes.channel(channelId)),
      rest.get(Routes.guildRoles(guildId)),
      rest.get(Routes.guildMember(guildId, me.id)),
    ])) as [{ type: number; guild_id?: string; permission_overwrites?: Overwrite[] }, { id: string; permissions: string }[], { roles: string[] }];
    if (channel.type !== 0 || channel.guild_id !== guildId) {
      return [...findings, { level: "bad", text: "CHANNEL_ID is not a normal text channel in that server" }];
    }
    const allowed = permissionsIn(guildId, me.id, member.roles, roles, channel.permission_overwrites);
    const missing = NEEDED.filter((name) => !(allowed & PermissionFlagsBits[name]));
    findings.push(
      missing.length
        ? { level: "bad", text: `In Cortana's channel, the bot lacks: ${missing.map((name) => name.replace(/(?<=[a-z])(?=[A-Z])/g, " ")).join(", ")}` }
        : { level: "ok", text: "The bot has every permission it needs in its channel" },
    );
  } catch {
    findings.push({ level: "bad", text: "The bot can't see the server or the channel. Check SERVER_ID, CHANNEL_ID and that it was invited" });
  }
  return findings;
}
