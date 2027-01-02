import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  ContainerBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  ThreadAutoArchiveDuration,
  type AnyThreadChannel,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandStringOption,
  type StringSelectMenuInteraction,
  type TextChannel,
} from "discord.js";
import { MODEL_NAMES } from "../agents/profiles.ts";
import type { DiscordPlace } from "../config.ts";
import { REASONING } from "../protocol.ts";
import { BRAIN_MODELS } from "./brain.ts";
import { privateChannels } from "../config.ts";
import { actions, kinds } from "./notebook.ts";
import { changesList, DISMISS, LONG_ANSWER, NotAllowed, type Button, type ButtonPress, type Call, type CallEvents, type Chat, type Room, type Command, type Extras, type ListCard, type Menu, type MenuPick, type Message, type Reply, type Said, type StatusCard } from "./chat.ts";
import { findVoice, joinCall, watchArrivals } from "./discord-voice.ts";
import { DISCORD_LIMIT, clip, split } from "./text.ts";

const TONES = { gray: 0x80848e, blue: 0x5865f2, yellow: 0xf0b232, green: 0x23a55a, red: 0xf23f43 };

const choices = (values: string[]) => values.map((value) => ({ name: value, value }));

const hostOption = (o: SlashCommandStringOption) => o.setName("host").setDescription("Host name").setRequired(true);

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName("task")
    .setDescription("Give an agent a task")
    .addStringOption((o) => o.setName("project").setDescription("Project name, or personal for work outside projects").setRequired(true))
    .addStringOption((o) => o.setName("prompt").setDescription("What to do").setRequired(true))
    .addStringOption((o) => o.setName("model").setDescription("Default: opus").addChoices(...choices([...MODEL_NAMES])))
    .addStringOption((o) => o.setName("reasoning").setDescription("Default: medium").addChoices(...choices([...REASONING])))
    .addStringOption((o) => o.setName("host").setDescription("Which Mac. Default: the best one available"))
    .addStringOption((o) => o.setName("after").setDescription("ID of the task or research it builds on. It starts once that is done"))
    .addBooleanOption((o) => o.setName("plan").setDescription("Make a plan first, and build nothing until you say so")),
  new SlashCommandBuilder().setName("status").setDescription("Show the worker and recent tasks"),
  new SlashCommandBuilder().setName("agents").setDescription("Show which coding agents are ready"),
  new SlashCommandBuilder().setName("usage").setDescription("Show how much of your Claude, Codex and Antigravity plans is used"),
  new SlashCommandBuilder()
    .setName("hosts")
    .setDescription("Manage the Macs that run tasks")
    .addSubcommand((s) => s.setName("list").setDescription("Show every host"))
    .addSubcommand((s) => s.setName("add").setDescription("Get a one-time code for another Mac"))
    .addSubcommand((s) => s.setName("pause").setDescription("Give a host no new tasks").addStringOption(hostOption))
    .addSubcommand((s) => s.setName("resume").setDescription("Let a host take tasks again").addStringOption(hostOption))
    .addSubcommand((s) =>
      s
        .setName("usual")
        .setDescription("Prefer a host for a project")
        .addStringOption((o) => o.setName("project").setDescription("Project name").setRequired(true))
        .addStringOption(hostOption),
    )
    .addSubcommand((s) =>
      s
        .setName("remove")
        .setDescription("Revoke a host's access at once")
        .addStringOption(hostOption),
    ),
  new SlashCommandBuilder()
    .setName("hub")
    .setDescription("Choose which Mac Cortana itself runs on")
    .addSubcommand((s) => s.setName("show").setDescription("Show where it runs, and which Macs can stand in"))
    .addSubcommand((s) => s.setName("move").setDescription("Make a Mac the main one, and move there").addStringOption(hostOption))
    .addSubcommand((s) => s.setName("add").setDescription("Let a Mac stand in when the main one is gone").addStringOption(hostOption))
    .addSubcommand((s) => s.setName("remove").setDescription("Don't run Cortana on a Mac any more").addStringOption(hostOption)),
  new SlashCommandBuilder()
    .setName("brain")
    .setDescription("Show or change the model Cortana itself runs on")
    .addStringOption((o) =>
      o.setName("model").setDescription("reset goes back to opus, medium").addChoices(...choices([...BRAIN_MODELS, "reset"])),
    )
    .addStringOption((o) => o.setName("reasoning").setDescription("Default: medium").addChoices(...choices([...REASONING]))),
  new SlashCommandBuilder()
    .setName("schedules")
    .setDescription("Show what is planned for later or waits for other work")
    .addStringOption((o) => o.setName("cancel").setDescription("ID of one to cancel")),
  new SlashCommandBuilder()
    .setName("waiting")
    .setDescription("Show what needs you, and which finished sessions are still open")
    .addStringOption((o) => o.setName("clear").setDescription("Task IDs to take off the list, or: all")),
  new SlashCommandBuilder().setName("inbox").setDescription("Review prioritized decisions and give feedback"),
  new SlashCommandBuilder().setName("goals").setDescription("List standing goals and their next steps"),
  new SlashCommandBuilder().setName("proactive").setDescription("See learned priorities and control background suggestions")
    .addStringOption((o) => o.setName("action").setDescription("Reset clears learned priorities and noticed habits").addChoices(...["pause", "resume", "reset"].map((name) => ({ name, value: name })))),
  new SlashCommandBuilder().setName("track").setDescription("Manage goals, commitments and project memory")
    .addStringOption((o) => o.setName("action").setDescription("What to do").setRequired(true).addChoices(...actions.map((name) => ({ name, value: name }))))
    .addIntegerOption((o) => o.setName("page").setDescription("List page").setMinValue(1).setMaxValue(30))
    .addStringOption((o) => o.setName("kind").setDescription("Required to add an entry").addChoices(...kinds.map((name) => ({ name, value: name }))))
    .addStringOption((o) => o.setName("text").setDescription("Entry or search terms").setMaxLength(240))
    .addStringOption((o) => o.setName("id").setDescription("Notebook ID for changes"))
    .addStringOption((o) => o.setName("project").setDescription("Project name").setMaxLength(60))
    .addStringOption((o) => o.setName("milestone").setDescription("Completed goal milestone").setMaxLength(240))
    .addStringOption((o) => o.setName("next").setDescription("Suggested next step").setMaxLength(240))
    .addStringOption((o) => o.setName("task").setDescription("Task ID or none to unlink"))
    .addStringOption((o) => o.setName("until").setDescription("Commitment waits for: release, a task ID, a pull request URL, or none").setMaxLength(200))
    .addStringOption((o) => o.setName("due").setDescription("Local YYYY-MM-DDTHH:mm or none to remove")),
  new SlashCommandBuilder().setName("brief").setDescription("Show what happened in the last 24 hours, what needs you and what is next"),
  new SlashCommandBuilder().setName("memory").setDescription("Show what Cortana remembers"),
  new SlashCommandBuilder()
    .setName("forget")
    .setDescription("Remove something Cortana remembers")
    .addStringOption((o) => o.setName("fact").setDescription("Its number in /memory, or some of its words").setRequired(true)),
  new SlashCommandBuilder()
    .setName("archive")
    .setDescription("Close the threads of finished tasks")
    .addStringOption((o) => o.setName("task").setDescription("Task IDs, or: all. Not needed inside the task's thread")),
  new SlashCommandBuilder()
    .setName("delete")
    .setDescription("Delete archived threads for good, after asking you")
    .addStringOption((o) => o.setName("task").setDescription("Task IDs. Default: every thread you archived with /archive")),
  new SlashCommandBuilder().setName("cleanup").setDescription("Show what finished tasks left on your Macs, and choose what to remove"),
  new SlashCommandBuilder()
    .setName("steer")
    .setDescription("Reach the agent or reviewer at work in this thread now, without queueing")
    .addStringOption((o) => o.setName("message").setDescription("What to tell it").setRequired(true)),
  new SlashCommandBuilder()
    .setName("mode")
    .setDescription("Change how the agent in this thread works, from its next run on")
    .addStringOption((o) => o.setName("reasoning").setDescription("How hard it thinks").addChoices(...choices([...REASONING])))
    .addBooleanOption((o) => o.setName("plan").setDescription("On: only plan until you say so. Off: change files again")),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop a task")
    .addStringOption((o) => o.setName("task").setDescription("Task ID. Not needed inside the task's thread")),
];

/** A task's post, with a colored edge. Discord allows no text of its own beside this. */
export function layOut({ tone, head, body, foot, buttons }: StatusCard, guildId: string): ContainerBuilder {
  const card = new ContainerBuilder()
    .setAccentColor(TONES[tone])
    .addTextDisplayComponents((text) => text.setContent(head))
    .addSeparatorComponents((line) => line)
    .addTextDisplayComponents((text) => text.setContent(body))
    .addSeparatorComponents((line) => line);
  const rows = rowsOf(buttons, guildId, false);
  // One button fits beside the last line. Discord has no room for more there.
  if (buttons.length === 1) return card.addSectionComponents((part) => part.addTextDisplayComponents((text) => text.setContent(foot)).setButtonAccessory(rows[0]!.components[0]!));
  card.addTextDisplayComponents((text) => text.setContent(foot));
  return rows.length ? card.addActionRowComponents(...rows) : card;
}

/** What a command shows, with each button beside what it is for. */
export function layOutList({ parts, tone, menu, buttons = [] }: ListCard, guildId: string): ContainerBuilder {
  const card = new ContainerBuilder();
  if (tone) card.setAccentColor(TONES[tone]);
  for (const part of parts) {
    if (part === "line") card.addSeparatorComponents((line) => line);
    else if (!part.button) card.addTextDisplayComponents((text) => text.setContent(part.text));
    else {
      const [row] = rowsOf([part.button], guildId, false);
      card.addSectionComponents((section) => section.addTextDisplayComponents((text) => text.setContent(part.text)).setButtonAccessory(row!.components[0]!));
    }
  }
  if (menu) card.addActionRowComponents(menuRow(menu));
  if (buttons.length) card.addActionRowComponents(...rowsOf(buttons, guildId, false));
  return card;
}

/** Discord takes 5 rows of 5 buttons. The first one stands out if it is the one you most likely want. */
export function rowsOf(buttons: Button[], guildId: string, standOut = true): ActionRowBuilder<ButtonBuilder>[] {
  const all = buttons.map((button, n) => {
    const made = new ButtonBuilder().setLabel(clip(button.label, 80));
    if ("id" in button) return made.setCustomId(button.id).setStyle(standOut && !n && button.id !== DISMISS ? ButtonStyle.Primary : ButtonStyle.Secondary);
    return made.setStyle(ButtonStyle.Link).setURL("url" in button ? button.url : `https://discord.com/channels/${guildId}/${button.threadId}`);
  });
  return Array.from({ length: Math.min(5, Math.ceil(all.length / 5)) }, (_, row) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(all.slice(row * 5, row * 5 + 5)),
  );
}

/** Puts Cortana's name where you mentioned it. A reply to one of its messages has no such mark, so it isn't a call. */
export function readCall(text: string, botId: string, roleId?: string): { text: string; called: boolean } {
  // Discord offers the bot's own role under the same name.
  const marks = [`<@${botId}>`, `<@!${botId}>`, ...(roleId ? [`<@&${roleId}>`] : [])];
  return { text: marks.reduce((all, mark) => all.replaceAll(mark, "@Cortana"), text), called: marks.some((mark) => text.includes(mark)) };
}

/** Opens a thread on a new post. Without one the post is of no use, and each new try would leave another behind. */
export async function threadOn(message: { startThread(options: { name: string; autoArchiveDuration: ThreadAutoArchiveDuration }): Promise<{ id: string }>; delete(): Promise<unknown> }, title: string): Promise<{ id: string }> {
  try {
    return await message.startThread({ name: title || "Task", autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
  } catch (error) {
    await message.delete().catch(() => {}); // Why there is no thread matters more.
    throw error;
  }
}

/** A menu takes a row of its own, above the buttons. */
function menuRow({ id, placeholder, options, picked }: Menu): ActionRowBuilder<StringSelectMenuBuilder> {
  const shown = options.slice(0, 25).map(({ value, label, detail }) => ({ value, label: clip(label, 100), description: clip(detail, 100), default: picked.includes(value) }));
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(clip(placeholder, 150)).setMinValues(0).setMaxValues(shown.length).addOptions(shown));
}

/** The only file that talks to Discord. */
export class DiscordChat implements Chat {
  readonly #token: string;
  readonly #place: DiscordPlace;
  readonly #log: (line: string) => void;
  // No message can ping anyone, whatever an agent writes.
  readonly #client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
    allowedMentions: { parse: [] },
  });

  #call: Call | undefined;

  constructor(token: string, place: DiscordPlace, log: (line: string) => void) {
    this.#token = token;
    this.#place = place;
    this.#log = log;
    this.#client.on(Events.Error, (error) => log(`Discord: ${error.name}`));
  }

  onCommand(handler: (command: Command) => Promise<Reply>): void {
    this.#client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      const { commandName: name, guildId, channelId, user } = interaction;
      const action = interaction.options.getSubcommand(false);
      const given = action ? (interaction.options.data[0]?.options ?? []) : interaction.options.data;
      const options = Object.fromEntries(given.map((o) => [o.name, String(o.value)]));
      if (action) options.action = action;
      void this.#answer(interaction, () => handler({ name, options, userId: user.id, guildId, channelId }));
    });
  }

  onButton(handler: (press: ButtonPress) => Promise<Reply>): void {
    this.#client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isButton()) return;
      const { customId: id, message, user, guildId } = interaction;
      const press = () => handler({ id, messageId: message.id, userId: user.id, guildId });
      void (id === DISMISS || changesList(id) ? this.#inPlace(interaction, press) : this.#answer(interaction, press));
    });
  }

  onPick(handler: (pick: MenuPick) => Promise<string>): void {
    this.#client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isStringSelectMenu()) return;
      const { message, user, guildId, values } = interaction;
      void this.#inPlace(interaction, () => handler({ messageId: message.id, userId: user.id, guildId, values }));
    });
  }

  onMessage(handler: (message: Message) => Promise<void>): void {
    this.#client.on(Events.MessageCreate, (message) => {
      if (message.author.bot || message.webhookId || message.system) return;
      const general = message.channelId === this.#place.generalChannelId;
      handler({
        ...(general ? readCall(message.content, message.client.user.id, message.guild?.members.me?.roles.botRole?.id) : { text: message.content }),
        userId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        files: message.attachments.first(10).map(({ name, url }) => ({ name, url })),
        replyTo: message.reference?.messageId,
        voice: message.flags.has(MessageFlags.IsVoiceMessage),
      }).catch((error: unknown) => this.#log(`could not handle a message: ${nameOf(error)}`));
    });
  }

  async start(): Promise<void> {
    const ready = new Promise<Client<true>>((resolve) => this.#client.once(Events.ClientReady, resolve));
    await this.#client.login(this.#token);
    const client = await ready;
    await this.#channel(); // Fails now, with a clear message, if the channel is wrong.
    const { generalChannelId } = this.#place;
    if (generalChannelId) await this.#channel(generalChannelId).catch((error: unknown) => this.#log(`could not open the general channel: ${nameOf(error)}`));
    await client.application.commands.set(COMMANDS, this.#place.guildId);
    this.#log(`signed in to Discord as ${client.user.tag}`);
  }

  async stop(): Promise<void> {
    this.#call?.leave();
    await this.#client.destroy();
  }

  async findVoice(channel: string | undefined): Promise<Room | { problem: string }> {
    if (!this.#client.isReady()) return { problem: "Discord isn't connected right now. Try again in a moment." };
    return findVoice(this.#client, this.#place, channel);
  }

  onArrival(handler: (room: Room) => void): void {
    if (this.#client.isReady()) watchArrivals(this.#client, this.#place, handler);
  }

  async joinVoice(channel: string | undefined, events: CallEvents): Promise<Call | { problem: string }> {
    if (!this.#client.isReady()) return { problem: "Discord isn't connected right now. Try again in a moment." };
    const call = await joinCall(this.#client, this.#place, channel, events, this.#log);
    if (!("problem" in call)) this.#call = call;
    return call;
  }

  async openThread(title: string, card: StatusCard, channelId?: string): Promise<{ threadId: string; messageId: string }> {
    const message = await (await this.#channel(channelId)).send({ components: [layOut(card, this.#place.guildId)], flags: MessageFlags.IsComponentsV2 });
    return { threadId: (await threadOn(message, title)).id, messageId: message.id };
  }

  async editStatus(messageId: string, card: StatusCard, channelId?: string): Promise<void> {
    // Posts from before there were cards have text of their own, which a card can't be mixed with.
    await (await this.#channel(channelId)).messages.edit(messageId, { content: null, components: [layOut(card, this.#place.guildId)], flags: MessageFlags.IsComponentsV2 });
  }

  async send(threadId: string, text: string, { files = [], buttons = [], notify = false, silent = false }: Extras = {}): Promise<string> {
    const message = await (await this.#thread(threadId)).send({
      ...this.#toYou(text, notify),
      files: files.map((file) => new AttachmentBuilder("bytes" in file ? file.bytes : Buffer.from(file.text), { name: file.name })),
      components: rowsOf(buttons, this.#place.guildId),
      ...(silent ? { flags: MessageFlags.SuppressNotifications } : {}),
    });
    return message.id;
  }

  /** Only questions, plans and reminders may ping, and only you. */
  #toYou(text: string, notify: boolean) {
    const { ownerId } = this.#place;
    return { content: clip(notify ? `<@${ownerId}> ${text}` : text, DISCORD_LIMIT), allowedMentions: { users: notify ? [ownerId] : [] } };
  }

  async history(threadId: string): Promise<Said[]> {
    const messages = await (await this.#thread(threadId)).messages.fetch({ limit: 50 });
    const { ownerId } = this.#place;
    // Others may be able to write there, but only you and the bot count.
    const known = [...messages.values()].reverse().filter(({ author, system }) => !system && (author.id === ownerId || author.id === this.#client.user?.id));
    return Promise.all(
      known.map(async ({ author, content, attachments }): Promise<Said> => {
        if (author.id === ownerId) return { by: "user", text: [content, ...attachments.map(({ name }) => `[Attached: ${name}]`)].filter(Boolean).join("\n") };
        const file = attachments.find(({ name }) => name === LONG_ANSWER);
        const full = file && (await textOf(file.url).catch((error: unknown) => this.#log(`could not read a long answer: ${nameOf(error)}`)));
        return { by: "agent", text: full ? `${content}\n\n[${LONG_ANSWER}]\n${full}` : content };
      }),
    );
  }

  async deletePost(messageId: string): Promise<void> {
    await (await this.#channel()).messages.delete(messageId).catch((error: { code?: unknown }) => {
      if (error.code !== RESTJSONErrorCodes.UnknownMessage) throw error;
    });
  }

  async archive(threadId: string): Promise<boolean> {
    try {
      await (await this.#thread(threadId)).setArchived(true);
      return true;
    } catch (error) {
      const { code } = error as { code?: unknown };
      // Deleted, or in a server the bot has left.
      if (code === RESTJSONErrorCodes.UnknownChannel || code === RESTJSONErrorCodes.MissingAccess) return false;
      throw error;
    }
  }

  async deleteThread(threadId: string, messageId: string, channelId?: string): Promise<boolean> {
    // Only "unknown" means that it is gone. Without access, it may well still be there.
    const unlessGone = (work: Promise<unknown>, gone: number) =>
      work.then(() => true, (error: { code?: unknown }) => {
        if (error.code === gone) return false;
        throw error.code === RESTJSONErrorCodes.MissingPermissions ? new NotAllowed() : error;
      });
    const deleted = await unlessGone(this.#thread(threadId).then(async (thread) => void (await thread.delete())), RESTJSONErrorCodes.UnknownChannel);
    await unlessGone(this.#channel(channelId).then((channel) => channel.messages.delete(messageId)), RESTJSONErrorCodes.UnknownMessage);
    return deleted;
  }

  async post(message: Reply, channelId?: string): Promise<void> {
    await (await this.#threadOrChannel(channelId)).send(typeof message === "string" ? message : this.#list(message));
  }

  async alert(reply: Reply, notify = false): Promise<void> {
    const { channelId, alertsChannelId = channelId } = this.#place;
    const message = typeof reply === "string" ? this.#toYou(reply, notify) : this.#list(reply);
    if (alertsChannelId !== channelId) {
      try {
        return void (await (await this.#channel(alertsChannelId)).send(message));
      } catch (error) {
        this.#log(`could not post in the alerts channel, so the main one is used: ${nameOf(error)}`);
      }
    }
    await (await this.#channel()).send(message);
  }

  async typing(placeId?: string): Promise<void> {
    await (await this.#threadOrChannel(placeId)).sendTyping();
  }

  async sendCard(text: string, buttons: { id: string; label: string }[], placeId?: string, notify = false): Promise<string> {
    const place = await this.#threadOrChannel(placeId);
    return (await place.send({ ...this.#toYou(text, notify), components: rowsOf(buttons, this.#place.guildId) })).id;
  }

  async closeCard(messageId: string, text: string, placeId?: string, buttons: Button[] = []): Promise<void> {
    const place = await this.#threadOrChannel(placeId);
    await place.messages.edit(messageId, { content: clip(text, DISCORD_LIMIT), components: rowsOf(buttons, this.#place.guildId) });
  }

  async postList(card: ListCard, channelId?: string): Promise<string> {
    return (await (await this.#channel(channelId)).send(this.#list(card))).id;
  }

  async editList(messageId: string, card: ListCard, channelId?: string): Promise<void> {
    await (await this.#channel(channelId)).messages.edit(messageId, this.#list(card));
  }

  /** Changes the message with the button or menu. It says nothing else if that works, or you would have one more answer to dismiss. */
  async #inPlace(interaction: ButtonInteraction | StringSelectMenuInteraction, handler: () => Promise<Reply>): Promise<void> {
    try {
      await interaction.deferUpdate();
      const reply = await handler();
      if (typeof reply !== "string") await interaction.editReply(this.#list(reply));
      else if (reply) await interaction.followUp({ content: reply, flags: MessageFlags.Ephemeral });
    } catch (error) {
      this.#log(`could not change a message: ${nameOf(error)}`);
      await interaction.followUp({ content: "That didn't work. Try again.", flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }

  #list(card: ListCard) {
    return { components: [layOutList(card, this.#place.guildId)], flags: MessageFlags.IsComponentsV2 } as const;
  }

  async #answer(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    handler: () => Promise<Reply>,
  ): Promise<void> {
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const reply = await handler();
      if (typeof reply !== "string") return void (await interaction.editReply(this.#list(reply)));
      const [first = "Done.", ...rest] = split(reply);
      await interaction.editReply(first);
      for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral });
    } catch (error) {
      this.#log(`could not answer ${interaction.isButton() ? "a button" : `/${interaction.commandName}`}: ${nameOf(error)}`);
      await interaction.editReply("Something went wrong. Check the hub's log.").catch(() => {});
    }
  }

  async #thread(id: string): Promise<AnyThreadChannel> {
    const thread = await this.#client.channels.fetch(id);
    if (!thread?.isThread()) throw new Error("the task's thread is gone");
    return thread;
  }

  async #threadOrChannel(id?: string): Promise<AnyThreadChannel | TextChannel> {
    return !id || privateChannels(this.#place).includes(id) || id === this.#place.generalChannelId ? this.#channel(id) : this.#thread(id);
  }

  async #channel(id = this.#place.channelId): Promise<TextChannel> {
    const channel = await this.#client.channels.fetch(id);
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== this.#place.guildId) {
      throw new Error("the configured channel is not a text channel in the configured server");
    }
    return channel;
  }
}

async function textOf(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Discord answered ${response.status}`);
  return response.text();
}

const nameOf = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");
