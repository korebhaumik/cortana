/** Notes that every hub can see, in the order they were posted. */
export interface Board {
  read(): Promise<Note[]>;
  post(text: string): Promise<string>;
  /** False if the note is gone. */
  edit(id: string, text: string): Promise<boolean>;
  remove(id: string): Promise<void>;
}
export interface Note {
  id: string;
  text: string;
  /** When it was posted. */
  at: number;
}

export interface Claim {
  id: string;
  term: number;
  host: string;
  address: string;
  beat: number;
  at: number;
  /** It has stopped by itself. A name says who comes next. */
  released: boolean;
  next?: string | undefined;
}

/** Discord limits edits to messages older than an hour. */
const REPLACE_AFTER_MS = 50 * 60_000;

const LINE = /^-# term (\d+) · beat (\d+) · (\S+) · (\S+)$/m;
const NEXT = /^⏸️ .*?(?:to \*\*(\S+)\*\*)?$/m;

function write({ term, host, address, beat, released, next }: Omit<Claim, "id" | "at">): string {
  const title = released ? `⏸️ Cortana has stopped on **${host}**${next ? ` and moves to **${next}**` : ""}` : `🟢 Cortana runs on **${host}**`;
  return `${title}\n-# term ${term} · beat ${beat} · ${host} · ${address}`;
}

function parse({ id, text, at }: Note): Claim[] {
  const [, term, beat, host, address] = LINE.exec(text) ?? [];
  if (!term) return [];
  const released = text.startsWith("⏸️");
  return [{ id, at, term: Number(term), beat: Number(beat), host: host!, address: address!, released, next: released ? NEXT.exec(text)?.[1] : undefined }];
}

const same = (a: Claim | undefined, b: Claim) => a?.id === b.id && a.beat === b.beat;

/** The highest term counts, and in it the claim that came first. */
const leaderOf = (claims: Claim[]) => claims.reduce<Claim | undefined>((best, claim) => (!best || claim.term > best.term ? claim : best), undefined);

/**
 * Decides which hub is active. A hub claims the next term by posting it, and Discord's order decides
 * between two that do so at once. Each hub changes only its own claim, so none can undo another's.
 */
export class Lease {
  readonly #board: Board;
  readonly #host: string;
  readonly #address: () => string;
  readonly #settleMs: number;
  #mine: Claim | undefined;

  constructor(options: { board: Board; host: string; address: () => string; settleMs: number }) {
    this.#board = options.board;
    this.#host = options.host;
    this.#address = options.address;
    this.#settleMs = options.settleMs;
  }

  get held(): boolean {
    return !!this.#mine;
  }

  /** The latest claim, whether or not its hub still runs. */
  async look(): Promise<Claim | undefined> {
    return leaderOf((await this.#board.read()).flatMap(parse));
  }

  /**
   * The new term, or undefined if another hub was first. `known` is the highest term this Mac has seen.
   * `silent` is the claim whose hub seems to be gone. If it shows any sign of life, this one backs off.
   */
  async claim(known: number, silent?: Claim): Promise<number | undefined> {
    const before = await this.look();
    if (silent && !same(before, silent)) return undefined;
    const term = Math.max(known, before?.term ?? 0) + 1;
    const claim = { term, host: this.#host, address: this.#address(), beat: 0, released: false };
    const id = await this.#board.post(write(claim));
    // Leaves time for a claim that was already on its way.
    await new Promise((resolve) => setTimeout(resolve, this.#settleMs));
    const claims = (await this.#board.read()).flatMap(parse);
    const alive = silent && claims.some((other) => other.id !== id && other.term === silent.term && !same(other, silent));
    if (leaderOf(claims)?.id !== id || alive) {
      await this.#board.remove(id);
      return undefined;
    }
    this.#mine = { ...claim, id, at: Date.now() };
    for (const old of claims) if (old.id !== id && old.term <= term) await this.#board.remove(old.id).catch(() => {});
    return term;
  }

  /**
   * Shows that this hub is alive. False if another one has taken over.
   * It writes before it reads, and a hub that takes over does too. So at least one of them sees the other.
   */
  async renew(): Promise<boolean> {
    const mine = this.#mine;
    if (!mine) return false;
    const next = { ...mine, beat: mine.beat + 1, address: this.#address() };
    const old = Date.now() - mine.at >= REPLACE_AFTER_MS;
    if (old || !(await this.#board.edit(mine.id, write(next)))) {
      next.id = await this.#board.post(write(next));
      next.at = Date.now();
    }
    const claims = (await this.#board.read()).flatMap(parse);
    if (old) await this.#board.remove(mine.id).catch(() => {});
    const leader = leaderOf(claims.filter(({ id }) => !old || id !== mine.id));
    if (leader?.id !== next.id) {
      this.#mine = undefined;
      await this.#board.remove(next.id).catch(() => {});
      return false;
    }
    this.#mine = next;
    return true;
  }

  /** Lets the next hub start at once, instead of waiting to be sure that this one is gone. */
  async release(next?: string): Promise<void> {
    const mine = this.#mine;
    this.#mine = undefined;
    if (mine) await this.#board.edit(mine.id, write({ ...mine, beat: mine.beat + 1, released: true, next })).catch(() => {});
  }

  /** Stops without telling anyone, when Discord can't be reached or another hub has taken over. */
  abandon(): void {
    this.#mine = undefined;
  }
}
