import { readFileSync } from "node:fs";

/** How a name sounds: "my-app" is said as "my app". */
export const spoken = (name: string) =>
  name
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** More words than this in place of one name mean that something else was said. */
const EXTRA = 2;

/**
 * Puts names into a transcript. `hinted` is what macOS's dictation heard. It listens for the names, but
 * leaves out punctuation and is worse at the rest. So where the two differ, only a name counts from it.
 */
export function withNames(text: string, hinted: string, names: string[]): string {
  const known = new Map(names.map((name) => [bare(name), name]));
  known.delete("");
  const ours = text.split(/\s+/).filter(Boolean);
  const theirs = hinted.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let [from, other] = [0, 0];
  for (const [n, m] of [...matches(ours.map(bare), theirs.map(bare)), [ours.length, theirs.length] as const]) {
    const heard = ours.slice(from, n);
    const name = known.get(bare(theirs.slice(other, m).join("")));
    const longest = name ? spoken(name).split(" ").length + EXTRA : 0;
    if (name && heard.length && heard.length <= longest && !known.has(bare(heard.join("")))) {
      out.push(inPlaceOf(heard, name));
    } else out.push(...heard);
    if (n < ours.length) out.push(ours[n]!);
    [from, other] = [n + 1, m + 1];
  }
  return bySound(out, known).join(" ");
}

/** What stood around the misheard words stays. */
function inPlaceOf(heard: string[], name: string): string {
  const before = /^[^\p{L}\p{N}]*/u.exec(heard[0]!)![0];
  const after = /(?:'s|’s)?[^\p{L}\p{N}]*$/u.exec(heard.at(-1)!)![0];
  return `${before}${name}${after}`;
}

/** After these comes a thing, so "in cut on" can only be a name. */
const BEFORE_NAME = /^(?:in|into|inside|about|for|from|of|with)$/;
/** After these it can be a verb too, as in "measure and cut on the line", unless the sentence ends or goes on like this. */
const MAYBE_BEFORE = /^(?:and|or|on|the|to|at)$/;
const AFTER_NAME = /^(?:and|or|is|project|projects|repo|repository|app|task|tasks|branch|code)$/;

/**
 * Finds names that both models wrote as something else that sounds the same, such as "cutton" or "cut on"
 * for catan. One word counts if it isn't a real one, and two only where they make no sense as words.
 */
function bySound(words: string[], known: Map<string, string>): string[] {
  const sounds = [...known].map(([plain, name]) => ({ plain, name, sound: sound(plain) })).filter((each) => each.sound.length >= 3);
  /** The closest one, since Cortana and catan have the same consonants. */
  const find = (heard: string) => {
    const alike = sounds.filter((each) => each.sound === sound(heard)).map((each) => ({ ...each, off: distance(heard, each.plain) }));
    return alike.filter(({ off }) => off <= MAX_OFF).sort((a, b) => a.off - b.off)[0]?.name;
  };
  const out: string[] = [];
  for (let n = 0; n < words.length; n++) {
    const word = words[n]!;
    const plain = bare(word.replace(/['’]s\b/, ""));
    const single = find(plain);
    if (single && !known.has(plain) && !isWord(plain)) {
      out.push(inPlaceOf([word], single));
      continue;
    }
    const next = words[n + 1];
    // A stop between the two, or before them, means that they don't belong together.
    const pair = next && /[\p{L}\p{N}]$/u.test(word) && !known.has(plain) && !known.has(bare(next)) ? find(plain + bare(next)) : undefined;
    const before = words[n - 1]?.toLowerCase() ?? "";
    const ends = !!next && (/[^\p{L}\p{N}]$/u.test(next) || !words[n + 2] || AFTER_NAME.test(bare(words[n + 2]!)));
    if (pair && (BEFORE_NAME.test(before) || (MAYBE_BEFORE.test(before) && ends))) {
      out.push(inPlaceOf([word, next!], pair));
      n++;
    } else out.push(word);
  }
  return out;
}

/** The consonants as they sound, since vowels are what gets misheard. */
const sound = (plain: string) =>
  plain
    .replace(/t?ch|sh/g, "X")
    .replace(/ph/g, "f")
    .replace(/gh/g, "") // As in "caught on".
    .replace(/c(?=[eiy])|z/g, "s")
    .replace(/ck|[cq]/g, "k")
    .replace(/x/g, "ks")
    .replace(/r(?![aeiouy])/g, "") // Often silent, so "cartan" is close, too.
    .replace(/^[aeiou]+/, "A")
    .replace(/[aeiouyhw]/g, "")
    .replace(/(.)\1+/g, "$1");

/** More different letters than this, and it only happens to have the same consonants. */
const MAX_OFF = 5;

/** How many letters to change, add or drop to get from one to the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, n) => n);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

let dictionary: string | undefined;
/** Whether macOS's word list has it. Without the list, every word counts as real, so nothing is changed. */
function isWord(plain: string): boolean {
  try {
    dictionary ??= `\n${readFileSync("/usr/share/dict/words", "utf8")}\n`;
  } catch {
    return true;
  }
  return dictionary.includes(`\n${plain}\n`);
}

/** The words that both have, in order: their places in each. */
function matches(a: string[], b: string[]): [number, number][] {
  const length = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) length[i]![j] = a[i] === b[j] ? length[i + 1]![j + 1]! + 1 : Math.max(length[i + 1]![j]!, length[i]![j + 1]!);
  }
  const found: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) found.push([i++, j++]);
    else if (length[i + 1]![j]! >= length[i]![j + 1]!) i++;
    else j++;
  }
  return found;
}
