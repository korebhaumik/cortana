import { DISMISS, type Chat } from "./chat.ts";

/** How long a passing notice stays. */
const PASSING_MS = 60_000;

export interface NoticesOptions {
  chat: Pick<Chat, "sendCard" | "deletePost">;
  mayAct(): boolean;
  log(line: string): void;
  passingMs?: number;
}

/** Short messages in the main channel with a Dismiss button. Discord offers its own only on answers to a command or button. */
export class Notices {
  readonly #options: NoticesOptions;
  /** The passing notice that is still there. */
  #last: { id: string; timer: NodeJS.Timeout } | undefined;
  /** One by one, so that a new notice always finds the one before it. */
  #work: Promise<void> = Promise.resolve();

  constructor(options: NoticesOptions) {
    this.#options = options;
  }

  /** Replaces the passing notice before it. A passing one also goes away by itself, others wait for you. */
  show(text: string, passing: boolean): Promise<void> {
    const { chat, mayAct, log, passingMs = PASSING_MS } = this.#options;
    this.#work = this.#work.then(async () => {
      if (!mayAct()) return;
      try {
        const id = await chat.sendCard(text, [{ id: DISMISS, label: "Dismiss" }]);
        const before = this.#last;
        this.#last = passing ? { id, timer: setTimeout(() => void this.#tidy(id), passingMs).unref() } : undefined;
        if (before) await this.#tidy(before.id, before.timer);
      } catch {
        log("could not post a notice");
      }
    });
    return this.#work;
  }

  /** You pressed Dismiss. This also works for a notice from before a restart. */
  async dismiss(id: string): Promise<void> {
    if (this.#last?.id === id) this.close();
    await this.#options.chat.deletePost(id);
  }

  close(): void {
    clearTimeout(this.#last?.timer);
    this.#last = undefined;
  }

  async #tidy(id: string, timer?: NodeJS.Timeout): Promise<void> {
    clearTimeout(timer);
    if (this.#last?.id === id) this.#last = undefined;
    if (this.#options.mayAct()) await this.#options.chat.deletePost(id).catch(() => this.#options.log("could not remove a notice"));
  }
}
