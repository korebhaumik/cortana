import { randomBytes } from "node:crypto";
import type { ButtonPress, Chat, ListCard, Menu, MenuPick } from "./chat.ts";

interface Open {
  messageId: string;
  /** What each button on it says now. */
  answers: Map<string, string>;
  pick?(values: string[]): Promise<void>;
  resolve(answer: string | undefined): void;
}

/** A card with a menu. What it says and its buttons depend on what is picked. */
export interface Choice {
  /** Missing if there is nothing to pick from. */
  menu?: Omit<Menu, "id" | "picked"> | undefined;
  view(picked: string[]): { card: ListCard; labels: string[] };
  /** What stays once it is answered, or nobody did in time. */
  closed(picked: string[], answer: string | undefined): ListCard;
}

const newId = () => randomBytes(8).toString("hex");
/** Buttons with these labels, and which ID stands for which. */
function named(labels: string[]) {
  const answers = new Map(labels.map((label) => [newId(), label]));
  return { answers, buttons: [...answers].map(([id, label]) => ({ id, label })) };
}

const CLOSED = "That question is already closed.";

/** Questions with buttons. Each takes one answer, only from a button on the message we posted. */
export class Cards {
  readonly #chat: Chat;
  readonly #open = new Set<Open>();

  constructor(chat: Chat) {
    this.#chat = chat;
  }

  /** The chosen label, or undefined if nobody answered in time. */
  async ask(text: string, labels: string[], ms: number, channelId?: string): Promise<string | undefined> {
    const { answers, buttons } = named(labels);
    const messageId = await this.#chat.sendCard(text, buttons, channelId);
    return this.#wait({ messageId, answers }, ms, (answer) => this.#chat.closeCard(messageId, `${text}\n\n**${answer ?? "Expired"}**`, channelId));
  }

  /** The same with a menu, and with what was picked when the button was pressed. */
  async choose({ menu, view, closed }: Choice, ms: number): Promise<{ answer: string | undefined; picked: string[] }> {
    const menuId = newId();
    let picked: string[] = [];
    const show = () => {
      const { card, labels } = view(picked);
      const { answers, buttons } = named(labels);
      return { answers, card: { ...card, buttons, ...(menu && { menu: { ...menu, id: menuId, picked } }) } };
    };
    const first = show();
    const messageId = await this.#chat.postList(first.card);
    let edits: Promise<unknown> = Promise.resolve(); // One after another, so that the latest one stays.
    const edit = (card: ListCard) => {
      const edited = edits.then(() => this.#chat.editList(messageId, card));
      edits = edited.catch(() => {});
      return edited;
    };
    const open: Omit<Open, "resolve"> = { messageId, answers: first.answers };
    if (menu) {
      open.pick = (values) => {
        picked = values.filter((value) => menu.options.some((option) => option.value === value));
        // The buttons get new IDs, so that one from before can't remove something you didn't see on it.
        const next = show();
        open.answers = next.answers;
        return edit(next.card);
      };
    }
    const answer = await this.#wait(open, ms, (answer) => edit(closed(picked, answer)));
    return { answer, picked };
  }

  #wait(open: Omit<Open, "resolve">, ms: number, close: (answer: string | undefined) => Promise<void>): Promise<string | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => card.resolve(undefined), ms);
      const card: Open = Object.assign(open, {
        resolve: (answer: string | undefined) => {
          clearTimeout(timer);
          this.#open.delete(card);
          close(answer).catch(() => {});
          resolve(answer);
        },
      });
      this.#open.add(card);
    });
  }

  /** The caller must already have checked who pressed it. */
  press({ id, messageId }: ButtonPress): string {
    const card = this.#on(messageId);
    const answer = card?.answers.get(id);
    if (!card || !answer) return card?.pick ? "You picked something else since then. Press the button that is there now." : CLOSED;
    card.resolve(answer);
    return `${answer}: got it.`;
  }

  /** Empty if it worked, since the message shows it. The caller must already have checked who picked. */
  async pick({ messageId, values }: MenuPick): Promise<string> {
    const card = this.#on(messageId);
    if (!card?.pick) return CLOSED;
    await card.pick(values);
    return "";
  }

  close(): void {
    for (const card of this.#open) card.resolve(undefined);
  }

  #on(messageId: string): Open | undefined {
    return [...this.#open].find((open) => open.messageId === messageId);
  }
}
