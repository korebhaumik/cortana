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

const BACK = new RegExp(
  String.raw`(?:^|[.!?…,]\s+)${FILLER}(?:(?:(?:take|put|bring|get|send|switch) me|let's|(?:i want to )?go|going|switch|return)\s+)*back to (?:cortana|kortana|cortona|cortina|katana)\b[\s,.!?]*`,
  "i",
);
const SWITCH = new RegExp(`^${FILLER}(?:(?:can|could) you )?(?:(?:put|patch) me through|connect me (?:to|with)|switch me (?:over )?to)\\b`, "i");

const straight = (text: string) => text.replaceAll("’", "'");

/** Whether you leave a task's agent to talk to Cortana again, with what you said before and after that. */
export function comesBack(said: string): { before: string; after: string } | undefined {
  const text = straight(said);
  const found = BACK.exec(text);
  if (!found) return undefined;
  const stop = /^[.!?…]/.test(found[0]) ? 1 : 0;
  return { before: text.slice(0, found.index + stop).trim(), after: text.slice(found.index + found[0].length).trim() };
}

/** You want to talk to another task, which Cortana has to find. */
export const switchesTask = (text: string) => SWITCH.test(straight(text));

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
