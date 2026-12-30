const TYPES: [RegExp, string][] = [
  [/\b(fix|bug|broken|crash|error|repair)/i, "fix"],
  [/\b(readme|docs?|documentation)\b/i, "docs"],
  [/\b(refactor|rename|clean ?up|simplify)/i, "refactor"],
  [/\btests?\b/i, "test"],
  [/\b(faster|speed up|performance|optimi[sz]e)/i, "perf"],
  [/\b(upgrade|bump|dependenc)/i, "chore"],
];
const FILLER = new Set("a an the to in on of for and or with please can you could that this it is so my our".split(" "));

/** Turns a request into a `type/short-description` branch name. */
export function branchName(request: string): string {
  // Only the opening words: "add a page, with tests" is a feature.
  const opening = request.trim().split(/\s+/).slice(0, 6).join(" ");
  const type = TYPES.find(([pattern]) => pattern.test(opening))?.[1] ?? "feat";
  const words = request
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word && !FILLER.has(word) && word !== type);
  let slug = "";
  for (const word of words.slice(0, 5)) {
    const next = slug ? `${slug}-${word}` : word.slice(0, 40);
    if (next.length > 40) break;
    slug = next;
  }
  return `${type}/${slug || "task"}`;
}
