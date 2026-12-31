export const DISCORD_LIMIT = 2000;

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bnvapi-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g, // Discord bot token
];

/** Hides credentials. Always run this before cutting text, so a cut can't leave half a key visible. */
export function redactor(known: string[]): (text: string) => string {
  return (text) => {
    let safe = text;
    for (const secret of known) if (secret) safe = safe.replaceAll(secret, "[hidden]");
    for (const pattern of SECRETS) safe = safe.replace(pattern, "[hidden]");
    return safe;
  };
}

/** A Markdown link or picture. A path with spaces or brackets is written as <path>. */
const LINK = /(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\n]+))\)/g;

/** The path a link has on the Mac, or undefined for one that leads elsewhere. Only pictures count when their path is relative. */
function localPath(picture: boolean, target: string): string | undefined {
  if (/^(?:file:\/\/)?\//.test(target)) return target.replace(/^file:\/\//, "");
  return picture && !/^[a-z][a-z\d+.-]*:/i.test(target) ? target : undefined;
}

/** The files on the Mac that a text links to or shows. */
export const localLinks = (text: string): string[] =>
  [...text.matchAll(LINK)].flatMap(([, mark, , quoted, bare]) => localPath(!!mark, quoted ?? bare!) ?? []);

/** Agents link to files on their Mac, which Discord can't open. Keeps only the link's words. */
export const withoutLocalLinks = (text: string) =>
  text.replace(LINK, (link, mark: string, words: string, quoted?: string, bare?: string) => {
    const path = localPath(!!mark, quoted ?? bare!);
    return path === undefined ? link : words || path.split("/").at(-1)!;
  });

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Disk space, as Finder counts it. */
export function space(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  let size = bytes / 1000;
  let unit = 0;
  for (; size >= 999.5 && unit < units.length - 1; unit++) size /= 1000;
  return `${size < 10 && unit ? size.toFixed(1) : Math.ceil(size)} ${units[unit]}`;
}

/** One line of text that Discord shows as written. */
export const plain = (text: string) => text.replace(/\s+/g, " ").trim().replace(/[\\*_~|`>#[\]()<@]/g, "\\$&");

/** Cuts text to fit Discord, preferring line breaks and keeping code blocks intact across messages. */
export function split(text: string, limit = DISCORD_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  let reopen = "";
  while (rest) {
    const room = limit - reopen.length - 4; // 4 leaves space to close a code block.
    let piece = rest;
    if (rest.length > room) {
      const line = rest.lastIndexOf("\n", room);
      const space = rest.lastIndexOf(" ", room);
      const cut = line > room / 2 ? line : space > room / 2 ? space : room;
      piece = rest.slice(0, cut).replace(/[\uD800-\uDBFF]$/, "");
    }
    rest = rest.slice(piece.length).replace(/^\n/, "");
    const body = reopen + piece;
    const fences = body.match(/^```.*$/gm) ?? [];
    const open = fences.length % 2 === 1;
    parts.push(open ? `${body}\n\`\`\`` : body);
    reopen = open && rest ? `${clip(fences.at(-1)!, 40)}\n` : "";
  }
  return parts;
}
