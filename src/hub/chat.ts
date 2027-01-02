import type { FileLink } from "../protocol.ts";
import type { Recording } from "./voice.ts";

export interface TextFile {
  name: string;
  text: string;
}

/** A file that isn't text, such as a picture. */
export interface BinaryFile {
  name: string;
  bytes: Buffer;
}

/** What a long answer is attached as. */
export const LONG_ANSWER = "answer.md";

/** One message in a task's thread. What the hub posts there counts as the agent's. */
export interface Said {
  by: "user" | "agent";
  text: string;
}

/** A voice channel that Cortana is in. */
export interface Call {
  channel: string;
  leave(): void;
}

export interface CallEvents {
  /** You said something, up to a pause. `others` says whether more people are there. */
  heard(speech: Recording, others: boolean): void;
  /** The call is over. It has a reason unless Cortana was told to leave. */
  ended(why?: string): void;
}

/** A voice channel of the server. */
export interface Room {
  id: string;
  name: string;
}

/** The button that removes the message it is on. */
export const DISMISS = "dismiss";

/** Why a call ended, if you simply left. */
export const YOU_LEFT = "you left";

/** The bot lacks the permission for this. */
export class NotAllowed extends Error {}

/** A task's post in the channel. */
export interface StatusCard {
  /** Yellow needs you or waits, red went wrong. */
  tone: "gray" | "blue" | "yellow" | "green" | "red";
  head: string;
  /** One labelled line for each detail. */
  body: string;
  foot: string;
  buttons: Button[];
}

/** A list that a command shows. */
export interface ListCard {
  /** The color of its edge, if it has one. */
  tone?: StatusCard["tone"];
  parts: ListPart[];
  /** Below the parts, with the buttons under it. */
  menu?: Menu;
  buttons?: Button[];
}

/** Some text, with a button beside it if it has one, or a line between two parts. */
export type ListPart = "line" | { text: string; button?: Button };

/** Plain text, or a list. */
export type Reply = string | ListCard;

/** These start the ID of a button that changes the list it is on. */
export const CLEAR = "clear:";
export const CANCEL = "cancel:";
/** Not "resume", which goes on with a task. */
export const PAUSE = "pause:";
export const UNPAUSE = "unpause:";
/** Your yes to something that was shown to you first. The answer takes its place. */
export const SURE = "sure:";
export const changesList = (id: string) => [CLEAR, CANCEL, PAUSE, UNPAUSE, SURE].some((start) => id.startsWith(start));

/** One that does something, or one that leads to a page or a thread. */
export type Button = { label: string } & ({ id: string } | { url: string } | { threadId: string });

/** A menu in which you can pick several things. */
export interface Menu {
  id: string;
  placeholder: string;
  /** At most 25. */
  options: { value: string; label: string; detail: string }[];
  picked: string[];
}

/** What can go with a message in a thread. */
export interface Extras {
  files?: (TextFile | BinaryFile)[];
  buttons?: Button[];
  /** Pings you. */
  notify?: boolean;
  /** Arrives without a notification. */
  silent?: boolean;
}

/** What the hub needs from Discord. Without a `channelId`, it means the main channel. Tests put a fake in its place. */
export interface Chat {
  onCommand(handler: (command: Command) => Promise<Reply>): void;
  onMessage(handler: (message: Message) => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Posts in a channel and opens a thread on that post. */
  openThread(title: string, card: StatusCard, channelId?: string): Promise<{ threadId: string; messageId: string }>;
  /** Edits the post a thread hangs from. */
  editStatus(messageId: string, card: StatusCard, channelId?: string): Promise<void>;
  /** Posts in a thread, and returns the message's ID. */
  send(threadId: string, text: string, extras?: Extras): Promise<string>;
  /** The latest messages in a thread, oldest first, with long answers in full. Fails if the thread is gone. */
  history(threadId: string): Promise<Said[]>;
  /** Posts in a channel. */
  post(message: Reply, channelId?: string): Promise<void>;
  /** Posts in the alerts channel, or the main one if there is none. It can notify you, but not with a list. */
  alert(message: Reply, notify?: boolean): Promise<void>;
  /** Shows that Cortana is writing, in a thread or channel, for about 10 seconds or until it posts there. */
  typing(placeId?: string): Promise<void>;
  /** Posts a message with buttons, in a thread or channel, and returns its ID. It can notify you. */
  sendCard(text: string, buttons: { id: string; label: string }[], placeId?: string, notify?: boolean): Promise<string>;
  /** Replaces the message's text and its buttons. Its files stay. */
  closeCard(messageId: string, text: string, placeId?: string, buttons?: Button[]): Promise<void>;
  /** Posts a list in a channel that can change later, and returns its ID. */
  postList(card: ListCard, channelId?: string): Promise<string>;
  editList(messageId: string, card: ListCard, channelId?: string): Promise<void>;
  /** Deletes a message in the main channel. Nothing happens if it is already gone. */
  deletePost(messageId: string): Promise<void>;
  /** Closes a thread. Writing in it opens it again. False if the thread is gone. */
  archive(threadId: string): Promise<boolean>;
  /** Deletes a thread and the post it hangs from, for good. False if the thread was already gone. */
  deleteThread(threadId: string, messageId: string, channelId?: string): Promise<boolean>;
  /** What the handler returns is shown only to you. For Dismiss it can be empty, and a list replaces the one with the button. */
  onButton(handler: (press: ButtonPress) => Promise<Reply>): void;
  /** You changed what is picked in a menu. What the handler returns is shown only to you, and can be empty. */
  onPick(handler: (pick: MenuPick) => Promise<string>): void;
  /** Finds a voice channel by its name, or the one you are in. */
  findVoice(channel: string | undefined): Promise<Room | { problem: string }>;
  /** Called shortly after you enter a voice channel, or if you are in one already. */
  onArrival(handler: (room: Room) => void): void;
  /** Joins a voice channel by its name, or the one you are in, and listens only to you. */
  joinVoice(channel: string | undefined, events: CallEvents): Promise<Call | { problem: string }>;
}

/** Everything that is picked in a menu now. */
export interface MenuPick extends Omit<ButtonPress, "id"> {
  values: string[];
}

export interface ButtonPress {
  id: string;
  messageId: string;
  userId: string;
  guildId: string | null;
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
  files: FileLink[];
  /** It mentions Cortana by name. */
  called?: boolean;
  replyTo?: string;
  /** Recorded in Discord, so its only file is what you said. */
  voice?: boolean;
}
