import { randomBytes } from "node:crypto";
import type { ButtonPress, Chat } from "./chat.ts";

interface Open {
  messageId: string;
  answers: Map<string, string>;
  resolve(answer: string | undefined): void;
}

/** Questions with buttons. Each takes one answer, only from a button on the message we posted. */
export class Cards {
  readonly #chat: Chat;
  readonly #open = new Set<Open>();

  constructor(chat: Chat) {
    this.#chat = chat;
  }

  /** The chosen label, or undefined if nobody answered in time. */
  async ask(text: string, labels: string[], ms: number, channelId?: string): Promise<string | undefined> {
    const answers = new Map(labels.map((label) => [randomBytes(8).toString("hex"), label]));
    const messageId = await this.#chat.sendCard(text, [...answers].map(([id, label]) => ({ id, label })), channelId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => card.resolve(undefined), ms);
      const card: Open = {
        messageId,
        answers,
        resolve: (answer) => {
          clearTimeout(timer);
          this.#open.delete(card);
          this.#chat.closeCard(messageId, `${text}\n\n**${answer ?? "Expired"}**`, channelId).catch(() => {});
          resolve(answer);
        },
      };
      this.#open.add(card);
    });
  }

  /** The caller must already have checked who pressed it. */
  press({ id, messageId }: ButtonPress): string {
    const card = [...this.#open].find((open) => open.messageId === messageId);
    const answer = card?.answers.get(id);
    if (!card || !answer) return "That question is already closed.";
    card.resolve(answer);
    return `${answer}: got it.`;
  }

  close(): void {
    for (const card of this.#open) card.resolve(undefined);
  }
}
