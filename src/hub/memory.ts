import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export const MAX_FACTS = 60;
export const MAX_FACT_LENGTH = 200;

/**
 * Cortana's lasting facts, one per line in a Markdown file that you can also edit by hand.
 * It is read fresh each time, so a hand edit counts at once.
 */
export class Memory {
  readonly #file: string;
  readonly #redact: (text: string) => string;

  constructor(file: string, redact: (text: string) => string) {
    this.#file = file;
    this.#redact = redact;
  }

  facts(): string[] {
    return this.#lines().filter(isFact).map(factOf);
  }

  /** What goes into Cortana's instructions. Never more than the limit, whatever the file holds. */
  forPrompt(): string {
    return this.facts()
      .slice(0, MAX_FACTS)
      .map((fact) => `- ${this.#redact(fact).slice(0, MAX_FACT_LENGTH)}`)
      .join("\n");
  }

  add(text: string): { saved: string } | { problem: string } {
    const fact = this.#redact(text).replace(/\s+/g, " ").trim().replace(/^(?:[-*#]+\s*)+/, "");
    if (!fact) return { problem: "There's nothing to save." };
    if (fact.length > MAX_FACT_LENGTH) return { problem: `That's too long. Keep it under ${MAX_FACT_LENGTH} characters.` };
    const facts = this.facts();
    if (facts.some((known) => known.toLowerCase() === fact.toLowerCase())) return { problem: "That's already saved." };
    if (facts.length >= MAX_FACTS) {
      return { problem: `Memory is full (${MAX_FACTS} facts). Forget or merge something first.` };
    }
    this.#write([...this.#lines(), `- ${fact}`]);
    return { saved: fact };
  }

  /** Takes a number from the list, or words that only one fact contains. */
  forget(which: string): { forgot: string } | { problem: string } {
    const facts = this.facts();
    const wanted = which.trim().toLowerCase();
    if (!wanted) return { problem: "Say which one, by its number or some of its words." };
    const exact = facts.findIndex((fact) => fact.toLowerCase() === wanted);
    const matches = facts.flatMap((fact, n) => (fact.toLowerCase().includes(wanted) ? [n] : []));
    const found = /^\d+$/.test(wanted) ? Number(wanted) - 1 : exact >= 0 ? exact : matches.length === 1 ? matches[0]! : -1;
    const forgot = facts[found];
    if (forgot === undefined) {
      return { problem: matches.length > 1 ? "Several facts match. Use its number or more of its words." : "No saved fact matches that." };
    }
    let n = -1;
    this.#write(this.#lines().filter((line) => !isFact(line) || ++n !== found));
    return { forgot };
  }

  #lines(): string[] {
    if (!existsSync(this.#file)) return ["# What Cortana remembers", ""];
    return readFileSync(this.#file, "utf8").trimEnd().split("\n");
  }

  #write(lines: string[]): void {
    writeFileSync(`${this.#file}.tmp`, `${lines.join("\n")}\n`, { mode: 0o600 });
    renameSync(`${this.#file}.tmp`, this.#file);
  }
}

/** Headings and blank lines are only there for you. */
const isFact = (line: string) => line.trim() !== "" && !line.trim().startsWith("#");
const factOf = (line: string) => line.trim().replace(/^[-*]\s+/, "");
