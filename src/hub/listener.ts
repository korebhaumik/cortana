import type { Heard } from "./brain.ts";
import { YOU_LEFT, type Call, type Chat } from "./chat.ts";
import { calls, comesBack, finishes, mutes, startsNotes, switchesTask } from "./spoken.ts";
import { clip, plain } from "./text.ts";
import { NoWords, type Recording, type Transcribe } from "./voice.ts";

export interface ListenerOptions {
  chat: Pick<Chat, "joinVoice">;
  /** Without it, Cortana can't join. */
  transcribe?: Transcribe | undefined;
  /** Passes on what you said, and returns once it is answered. */
  hear(message: Heard): Promise<void>;
  /** Tells a task's agent what you said, and shows it in the thread. Returns why, if you can't talk to it any more. */
  tell(taskId: string, text: string): string | undefined;
  post(text: string): Promise<void>;
  /** Posts something you can dismiss. If it is passing, it also goes away by itself. */
  notice(text: string, passing: boolean): Promise<void>;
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
  /** Ignores you until you say Cortana's name. */
  #muted = false;
  /** The task whose agent you talk to, instead of Cortana. */
  #task: string | undefined;
  /** What you said since you began to think out loud. */
  #notes: string[] | undefined;
  /** Notes you are done with, which Cortana hasn't seen yet. */
  #finished: string[] = [];
  #passing = false;
  #problem = "";

  constructor(options: ListenerOptions) {
    this.#options = options;
  }

  /** The voice channel Cortana is in. */
  get channel(): string | undefined {
    return this.#call?.channel;
  }

  get joining(): boolean {
    return this.#joining;
  }

  /** In a call, or still passing on what was said there. */
  get busy(): boolean {
    return !!this.#call || this.#joining || this.#passing || !!this.#notes;
  }

  get muted(): boolean {
    return this.#muted;
  }

  /** Stays in the call, but ignores what you say. Notes and the task you talk to wait. */
  mute(on: boolean): string {
    if (!this.#call) return "I'm not in a voice channel.";
    this.#muted = on;
    return on ? "Ignoring what the user says in the voice channel, until they say your name." : "Listening again.";
  }

  get talksTo(): string | undefined {
    return this.#task;
  }

  /** From now on, what you say goes straight to that task's agent. */
  connect(taskId: string): string {
    if (!this.#call) return "I'm not in a voice channel, so there is no one to put through. Use message_task to pass something on.";
    if (this.#notes) return "The user is thinking out loud right now. They have to finish that first.";
    this.#task = taskId;
    // What you said while Cortana was still looking for the task was already meant for its agent.
    for (const text of this.#said.splice(0)) {
      const rest = this.#task ? this.#route(text) : text; // You may have come back already.
      if (rest) this.#said.push(rest);
    }
    if (!this.#task) return "The user was put through, but is already back with you.";
    return 'Connected. What the user says in the voice channel goes to that agent, word for word, until they say "back to Cortana".';
  }

  disconnect(): string {
    if (!this.#task) return "The user is already talking to you.";
    this.#task = undefined;
    return "The user is talking to you again.";
  }

  get takesNotes(): boolean {
    return !!this.#notes;
  }

  /** Only writes down what you say, until you are done. */
  startNotes(): string {
    if (!this.#call) return "I'm not in a voice channel, so there is nothing to take notes of. The user can write their thoughts here, or ask me to join.";
    // What you said while Cortana was still working out that you want this.
    this.#notes ??= this.#said.splice(0);
    return 'Taking notes. The user says "done" when they have finished, and the notes then arrive as one message.';
  }

  finishNotes(): string {
    const notes = this.#notes;
    if (!notes) return "I'm not taking notes.";
    this.#notes = undefined;
    if (!notes.length) return "There was nothing in the notes.";
    this.#finished.push(notes.join("\n"));
    void this.#pass();
    return "The notes arrive as the next message.";
  }

  dropNotes(): string {
    if (!this.#notes) return "I'm not taking notes.";
    this.#notes = undefined;
    return "Dropped the notes.";
  }

  async join(wanted?: string): Promise<string> {
    const { chat, transcribe, notice, mayAct } = this.#options;
    if (!transcribe) return "I can't listen on this Mac.";
    if (this.#joining) return "I'm already joining a voice channel.";
    this.#joining = true;
    const number = ++this.#number;
    try {
      this.#call?.leave();
      this.#call = undefined;
      this.#task = undefined;
      this.#muted = false;
      this.#problem = "";
      let ended = false;
      const call = await chat.joinVoice(wanted, {
        heard: (speech, others) => void (this.#hearing = this.#hearing.then(() => this.#hear(transcribe, speech, others))),
        ended: (why) => {
          ended = true;
          if (number !== this.#number) return;
          const channel = this.#call?.channel;
          this.#call = undefined;
          this.#wrapUp(number);
          if (why && channel && mayAct()) void notice(`👋 I left **${plain(channel)}**, because ${why}.`, why === YOU_LEFT);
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
      if (!this.#call) this.#wrapUp(number); // Your notes from the channel it left would wait forever.
    }
  }

  /** Once it is in no channel. Your last sentence is still being written down, and goes where the others went. */
  #wrapUp(number: number): void {
    this.#hearing = this.#hearing.then(() => {
      if (number !== this.#number) return;
      this.#task = undefined;
      this.#muted = false;
      if (this.#options.mayAct()) this.finishNotes();
    });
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
      if (error instanceof NoWords || reason === this.#problem || this.#muted || !mayAct()) return;
      this.#problem = reason;
      await post(`⚠️ I couldn't make out what you said: ${plain(reason)}.`).catch(() => log("could not say that listening failed"));
      return;
    }
    this.#problem = "";
    if (!mayAct()) return;
    if (this.#muted) {
      const called = calls(text);
      if (called === undefined) return;
      this.#muted = false;
      const where = this.#notes ? " and still taking notes" : this.#task ? ", and you're still talking to the task" : "";
      await post(`👂 I'm listening again${where}.`).catch(() => log("could not say that I listen again"));
      if (!called) return;
      text = called;
      others = false; // You just called Cortana.
    }
    // Notes and an agent can be about muting something, so there you have to say who you mean.
    if (mutes(text) && ((!this.#notes && !this.#task && !others) || /\bcortana\b/i.test(text))) {
      this.#muted = true;
      await post("🔇 I've stopped listening. Say \"Cortana\" when you need me.").catch(() => log("could not say that I stopped listening"));
      return;
    }
    // With others there, you may be talking to them.
    // Notes are the exception: you asked for them, and nothing happens until you agree to it.
    if (others && !this.#notes && !/\bcortana\b/i.test(text)) return;
    if (this.#task && !this.#notes) {
      const rest = this.#route(others ? text.replace(/^(?:(?:hey|okay|ok)[\s,]+)?cortana[\s,.!?]+/i, "") : text);
      if (rest === undefined) return;
      if (!this.#task && comesBack(text)) await post("↩️ You're back with me.").catch(() => log("could not say that the user is back"));
      if (!rest) return;
      text = rest;
    }
    if (this.#notes || startsNotes(text)) return this.#note(text);
    // Cortana acts on this without asking, so you should see what was understood.
    await post(`🎙️ I heard: ${plain(clip(redact(text), 1500))}`).catch(() => log("could not show what was said"));
    this.#said.push(text);
    void this.#pass();
  }

  /** Tells the agent you are talking to. Returns what is for Cortana instead, which can be nothing but your return. */
  #route(text: string): string | undefined {
    const task = this.#task!;
    const back = comesBack(text);
    if (back || switchesTask(text)) this.#task = undefined;
    const words = back ? back.before : this.#task ? text : "";
    const problem = words && this.#options.tell(task, words);
    if (problem) {
      this.#task = undefined;
      this.#options.post(`⚠️ I couldn't pass that on, so you're back with me: ${plain(problem)}`).catch(() => this.#options.log("could not say that a task is gone"));
    }
    return back ? back.after : this.#task || problem ? undefined : text;
  }

  async #note(text: string): Promise<void> {
    const { redact, post, log } = this.#options;
    const say = (line: string) => post(line).catch(() => log("could not show a note"));
    const first = !this.#notes;
    const notes = (this.#notes ??= []);
    const { words, end } = finishes(text);
    if (words) {
      notes.push(words);
      await say(`📝 ${plain(clip(redact(words), 1500))}`);
    }
    if (end === "drop") {
      this.dropNotes();
      await say("🗑️ Dropped those notes.");
    } else if (end === "done") {
      if (!notes.length) await say("📝 There was nothing in those notes.");
      this.finishNotes();
    } else if (first) {
      await say('Go on, I\'m only taking notes. Say "done" when you\'ve finished, or "drop the notes".');
    }
  }

  /** What you add while Cortana is busy goes along as one message, so that corrections aren't queued one by one. */
  async #pass(): Promise<void> {
    if (this.#passing) return;
    this.#passing = true;
    try {
      while ((this.#said.length || this.#finished.length) && this.#options.mayAct()) {
        const notes = this.#said.length ? undefined : this.#finished.shift();
        await this.#options.hear({ text: notes ?? this.#said.splice(0).join("\n"), files: [], spoken: true, live: true, ...(notes === undefined ? {} : { notes: true }) });
      }
    } finally {
      this.#passing = false;
    }
  }
}
