/** What the hub needs from Discord. Tests put a fake in its place. */
export interface Chat {
  onCommand(handler: (command: Command) => Promise<string>): void;
  onMessage(handler: (message: Message) => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Posts in the main channel and opens a thread on that post. */
  openThread(title: string, text: string): Promise<{ threadId: string; messageId: string }>;
  /** Edits the main channel post a thread hangs from. */
  editStatus(messageId: string, text: string): Promise<void>;
  send(threadId: string, text: string): Promise<void>;
}

export interface Command {
  name: string;
  options: Record<string, string | undefined>;
  userId: string;
  guildId: string | null;
  channelId: string;
}

export interface Message {
  text: string;
  userId: string;
  guildId: string | null;
  channelId: string;
  hasAttachments: boolean;
}
