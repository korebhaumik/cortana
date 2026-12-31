import type { Heard } from "./brain.ts";
import type { Call, Chat } from "./chat.ts";
import { clip, plain } from "./text.ts";
import { NoWords, type Recording, type Transcribe } from "./voice.ts";

export interface ListenerOptions {
  chat: Pick<Chat, "joinVoice">;
  /** Without it, Cortana can't join. */
  transcribe?: Transcribe | undefined;
  /** Passes on what you said, and returns once it is answered. */
  hear(message: Heard): Promise<void>;
  post(text: string): Promise<void>;
  redact(text: string): string;
  mayAct(): boolean;
  log(line: string): void;
}

/** Listens to you in a voice channel, and passes on each sentence as if you had written it. */
export class Listener {
  readonly #options: ListenerOptions;
  #call: Call | undefined;
  /** Counts the calls, so that a late event of an earlier one changes nothing. */
  #number = 0;
  #joining = false;
  /** Sentences are written down one by one, in order. */
  #hearing: Promise<void> = Promise.resolve();
  #said: string[] = [];
  #passing = false;
  #problem = "";

  constructor(options: ListenerOptions) {
    this.#options = options;
  }

  /** The voice channel Cortana is in. */
  get channel(): string | undefined {
    return this.#call?.channel;
  }

  /** In a call, or still passing on what was said there. */
  get busy(): boolean {
    return !!this.#call || this.#joining || this.#passing;
  }

  async join(wanted?: string): Promise<string> {
    const { chat, transcribe, post, mayAct, log } = this.#options;
    if (!transcribe) return "I can't listen on this Mac.";
    if (this.#joining) return "I'm already joining a voice channel.";
    this.#joining = true;
    try {
      this.#call?.leave();
      this.#call = undefined;
      this.#problem = "";
      const number = ++this.#number;
      let ended = false;
      const call = await chat.joinVoice(wanted, {
        heard: (speech, others) => void (this.#hearing = this.#hearing.then(() => this.#hear(transcribe, speech, others))),
        ended: (why) => {
          ended = true;
          if (number !== this.#number) return;
          const channel = this.#call?.channel;
          this.#call = undefined;
          if (why && channel && mayAct()) post(`👋 I left **${plain(channel)}**, because ${why}.`).catch(() => log("could not say that I left a voice channel"));
        },
      });
      if ("problem" in call) return call.problem;
      if (ended || !mayAct()) {
        call.leave();
        return `The connection to ${call.channel} was lost at once. Try again.`;
      }
      this.#call = call;
      return `Joined ${call.channel}, and listening to the user there. I can't speak, so answers appear in this channel.`;
    } finally {
      this.#joining = false;
    }
  }

  leave(): string {
    const call = this.#call;
    if (!call) return "I'm not in a voice channel.";
    this.#call = undefined;
    call.leave();
    return `Left ${call.channel}.`;
  }

  async #hear(transcribe: Transcribe, speech: Recording, others: boolean): Promise<void> {
    const { redact, post, mayAct, log } = this.#options;
    if (!mayAct()) return;
    let text: string;
    try {
      text = await transcribe(speech);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      // Noise has no words, and the same fault with every sentence is worth saying only once.
      if (error instanceof NoWords || reason === this.#problem || !mayAct()) return;
      this.#problem = reason;
      await post(`⚠️ I couldn't make out what you said: ${plain(reason)}.`).catch(() => log("could not say that listening failed"));
      return;
    }
    this.#problem = "";
    // With others there, you may be talking to them.
    if (!mayAct() || (others && !/\bcortana\b/i.test(text))) return;
    // Cortana acts on this without asking, so you should see what was understood.
    await post(`🎙️ I heard: ${plain(clip(redact(text), 1500))}`).catch(() => log("could not show what was said"));
    this.#said.push(text);
    void this.#pass();
  }

  /** What you add while Cortana is busy goes along as one message, so that corrections aren't queued one by one. */
  async #pass(): Promise<void> {
    if (this.#passing) return;
    this.#passing = true;
    try {
      while (this.#said.length && this.#options.mayAct()) {
        await this.#options.hear({ text: this.#said.splice(0).join("\n"), files: [], spoken: true, live: true });
      }
    } finally {
      this.#passing = false;
    }
  }
}
