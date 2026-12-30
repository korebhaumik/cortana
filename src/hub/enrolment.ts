import { randomInt } from "node:crypto";

const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // Without characters that look alike.
const MAX_WRONG = 5;

/** One-time codes for adding a host. Only the newest one works, and a hub restart cancels it. */
export class Enrolment {
  static readonly LIFETIME_MS = 10 * 60_000;
  #code: string | undefined;
  #expires = 0;
  #wrong = 0;
  readonly #now: () => number;

  constructor(now = Date.now) {
    this.#now = now;
  }

  issue(): string {
    const part = () => Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    this.#code = `${part()}-${part()}`;
    this.#expires = this.#now() + Enrolment.LIFETIME_MS;
    this.#wrong = 0;
    return this.#code;
  }

  get open(): boolean {
    return this.#code !== undefined && this.#now() < this.#expires;
  }

  check(code: string): boolean {
    if (!this.open) return false;
    if (code.trim().toUpperCase() === this.#code) return true;
    if (++this.#wrong >= MAX_WRONG) this.cancel();
    return false;
  }

  cancel(): void {
    this.#code = undefined;
  }
}
