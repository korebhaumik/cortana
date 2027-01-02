import { PermissionFlagsBits, PermissionsBitField, REST, Routes } from "discord.js";
import type { DiscordPlace } from "../config.ts";
import type { Finding } from "../doctor.ts";

/** What it takes to post an alert. */
const TO_POST = ["ViewChannel", "SendMessages"] as const;
const NEEDED = ["ViewChannel", "SendMessages", "CreatePublicThreads", "SendMessagesInThreads", "ReadMessageHistory", "AttachFiles"] as const;
/** Only for /delete, so Cortana works without it. */
const TO_DELETE = "ManageThreads";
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
export async function checkDiscord(token: string, { guildId, channelId, alertsChannelId, inboxChannelId, insightsChannelId, goalsChannelId, generalChannelId }: DiscordPlace, rest = new REST({ timeout: 15_000, retries: 1 })): Promise<Finding[]> {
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
  let roles: { id: string; permissions: string }[];
  let member: { roles: string[] };
  try {
    [roles, member] = (await Promise.all([rest.get(Routes.guildRoles(guildId)), rest.get(Routes.guildMember(guildId, me.id))])) as [typeof roles, typeof member];
  } catch {
    return [...findings, { level: "bad", text: "The bot can't see the server. Check SERVER_ID and that it was invited" }];
  }
  const check = async (id: string, setting: string, where: string, needed: readonly (keyof typeof PermissionFlagsBits)[]): Promise<Finding> => {
    let channel: { type: number; guild_id?: string; permission_overwrites?: Overwrite[] };
    try {
      channel = (await rest.get(Routes.channel(id))) as typeof channel;
    } catch {
      return { level: "bad", text: `The bot can't see ${where}. Check ${setting} and that the bot may view it` };
    }
    if (channel.type !== 0 || channel.guild_id !== guildId) return { level: "bad", text: `${setting} is not a normal text channel in that server` };
    const allowed = permissionsIn(guildId, me.id, member.roles, roles, channel.permission_overwrites);
    const missing = needed.filter((name) => !(allowed & PermissionFlagsBits[name]));
    if (needed === NEEDED && !missing.length && !(allowed & PermissionFlagsBits[TO_DELETE])) {
      return { level: "note", text: `The bot has every permission it needs in ${where}. To delete archived threads with /delete, also give it Manage Threads` };
    }
    return missing.length
      ? { level: "bad", text: `In ${where}, the bot lacks: ${missing.map((name) => name.replace(/(?<=[a-z])(?=[A-Z])/g, " ")).join(", ")}` }
      : { level: "ok", text: `The bot has every permission it needs in ${where}` };
  };
  findings.push(await check(channelId, "CHANNEL_ID", "Cortana's channel", NEEDED));
  if (alertsChannelId) findings.push(await check(alertsChannelId, "ALERTS_CHANNEL_ID", "the alerts channel", TO_POST));
  if (inboxChannelId) findings.push(await check(inboxChannelId, "INBOX_CHANNEL_ID", "the inbox channel", [...TO_POST, "ReadMessageHistory"]));
  if (insightsChannelId) findings.push(await check(insightsChannelId, "INSIGHTS_CHANNEL_ID", "the insights channel", TO_POST));
  if (goalsChannelId) findings.push(await check(goalsChannelId, "GOALS_CHANNEL_ID", "the goals channel", ["ViewChannel", "SendMessages", "CreatePublicThreads", "SendMessagesInThreads", "ReadMessageHistory"]));
  if (generalChannelId) findings.push(await check(generalChannelId, "GENERAL_CHANNEL_ID", "the general channel", NEEDED));
  return findings;
}
