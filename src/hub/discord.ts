import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
  type ChatInputCommandInteraction,
  type TextChannel,
} from "discord.js";
import { MODEL_NAMES } from "../agents/profiles.ts";
import type { Chat, Command, Message } from "./chat.ts";
import { DISCORD_LIMIT, clip } from "./text.ts";

const REASONING = ["low", "medium", "high"];
const choices = (values: string[]) => values.map((value) => ({ name: value, value }));

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName("task")
    .setDescription("Give a coding agent a task on its own branch")
    .addStringOption((o) => o.setName("project").setDescription("Project name").setRequired(true))
    .addStringOption((o) => o.setName("prompt").setDescription("What to do").setRequired(true))
    .addStringOption((o) => o.setName("model").setDescription("Default: opus").addChoices(...choices([...MODEL_NAMES])))
    .addStringOption((o) => o.setName("reasoning").setDescription("Default: medium").addChoices(...choices(REASONING))),
  new SlashCommandBuilder().setName("status").setDescription("Show the worker and recent tasks"),
  new SlashCommandBuilder().setName("agents").setDescription("Show which coding agents are ready"),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop a task")
    .addStringOption((o) => o.setName("task").setDescription("Task ID. Not needed inside the task's thread")),
];

/** The only file that talks to Discord. */
export class DiscordChat implements Chat {
  readonly #token: string;
  readonly #place: { guildId: string; channelId: string };
  readonly #log: (line: string) => void;
  // No message can ping anyone, whatever an agent writes.
  readonly #client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });

  constructor(token: string, place: { guildId: string; channelId: string }, log: (line: string) => void) {
    this.#token = token;
    this.#place = place;
    this.#log = log;
    this.#client.on(Events.Error, (error) => log(`Discord: ${error.name}`));
  }

  onCommand(handler: (command: Command) => Promise<string>): void {
    this.#client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand()) void this.#answer(interaction, handler);
    });
  }

  onMessage(handler: (message: Message) => Promise<void>): void {
    this.#client.on(Events.MessageCreate, (message) => {
      if (message.author.bot || message.webhookId || message.system) return;
      handler({
        text: message.content,
        userId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        hasAttachments: message.attachments.size > 0,
      }).catch((error: unknown) => this.#log(`could not handle a message: ${nameOf(error)}`));
    });
  }

  async start(): Promise<void> {
    const ready = new Promise<Client<true>>((resolve) => this.#client.once(Events.ClientReady, resolve));
    await this.#client.login(this.#token);
    const client = await ready;
    await this.#channel(); // Fails now, with a clear message, if the channel is wrong.
    await client.application.commands.set(COMMANDS, this.#place.guildId);
    this.#log(`signed in to Discord as ${client.user.tag}`);
  }

  async stop(): Promise<void> {
    await this.#client.destroy();
  }

  async openThread(title: string, text: string): Promise<{ threadId: string; messageId: string }> {
    const message = await (await this.#channel()).send(clip(text, DISCORD_LIMIT));
    const thread = await message.startThread({
      name: title || "Task",
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    });
    return { threadId: thread.id, messageId: message.id };
  }

  async editStatus(messageId: string, text: string): Promise<void> {
    await (await this.#channel()).messages.edit(messageId, clip(text, DISCORD_LIMIT));
  }

  async send(threadId: string, text: string): Promise<void> {
    const thread = await this.#client.channels.fetch(threadId);
    if (!thread?.isThread()) throw new Error("the task's thread is gone");
    await thread.send(text);
  }

  async #answer(interaction: ChatInputCommandInteraction, handler: (command: Command) => Promise<string>): Promise<void> {
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const options = Object.fromEntries(interaction.options.data.map((o) => [o.name, String(o.value)]));
      const { commandName: name, guildId, channelId, user } = interaction;
      const reply = await handler({ name, options, userId: user.id, guildId, channelId });
      await interaction.editReply(clip(reply, DISCORD_LIMIT));
    } catch (error) {
      this.#log(`could not answer /${interaction.commandName}: ${nameOf(error)}`);
      await interaction.editReply("Something went wrong. Check the hub's log.").catch(() => {});
    }
  }

  async #channel(): Promise<TextChannel> {
    const channel = await this.#client.channels.fetch(this.#place.channelId);
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== this.#place.guildId) {
      throw new Error("the configured channel is not a text channel in the configured server");
    }
    return channel;
  }
}

const nameOf = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");
