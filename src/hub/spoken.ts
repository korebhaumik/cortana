/** Words people start with that mean nothing here. */
const FILLER = String.raw`(?:(?:ok|okay|so|hey|hi|alright|all right|right|well|and|um|uh|now|please|yeah|actually|cortana)[\s,.!]+)*`;

const THINKING = new RegExp(
  `^${FILLER}(?:${[
    "(?:(?:can|could|will) you |i want you to |just )*(?:hear|listen to) (?:out )?(?:my|this|an?) (?:\\w+ )?(?:plan|idea|thoughts?)",
    "(?:just )?hear me out",
    "i(?:'m| am| have been|'ve been) (?:just )?thinking (?:about|of|through)",
    "(?:let me|let's|i want to|i'd like to|i'm going to) (?:just )?(?:think (?:out loud|aloud|this through|something through)|brainstorm)",
    "i(?:'ve got| have| got) (?:an?|this) (?:\\w+ )?(?:idea|plan)",
    "(?:(?:can|could) you |just )*take (?:some |a few )?notes",
  ].join("|")})\\b`,
  "i",
);

/** The words have to be a sentence of their own, since "done" comes up while you think, too. */
const last = (words: string) => new RegExp(`(?:^|[.!?…]\\s+)${FILLER}(?:${words})(?:[\\s,]+(?:cortana|thanks|thank you|now))*[\\s.!]*$`, "i");
const DONE = last("(?:i'm |i am |we're |and )?(?:done|finished)|that's (?:it|all|everything|the plan|the idea|my plan|my idea)(?: for now)?");
const DROP = last("(?:drop|discard|cancel|delete|scrap|forget) (?:the|my|those|these) notes");

const straight = (text: string) => text.replaceAll("’", "'");

/** You are about to think out loud. */
export const startsNotes = (text: string) => THINKING.test(straight(text));

/** Whether this ends the notes, and what you said before that. */
export function finishes(said: string): { words: string; end?: "done" | "drop" } {
  const text = straight(said).trim();
  for (const [end, pattern] of [["drop", DROP], ["done", DONE]] as const) {
    const found = pattern.exec(text);
    // The full stop before it belongs to the words.
    if (found) return { words: text.slice(0, found.index + (/^[.!?…]/.test(found[0]) ? 1 : 0)).trim(), end };
  }
  return { words: text };
}
