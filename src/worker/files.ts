import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { localLinks } from "../hub/text.ts";
import type { FileLink } from "../protocol.ts";

const MAX_BYTES = 25 * 1024 * 1024;
/** Discord takes 10 MB from a bot, and the connection to the hub 16 MB with everything in it. */
const MAX_SENT_BYTES = 8 * 1024 * 1024;
/** Discord takes 10 files in a message, and the diff and a long answer may be two of them. */
const MAX_SENT = 8;
const MEDIA = /\.(?:png|jpe?g|gif|webp|heic|svg|mp4|mov|webm)$/i;
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Downloads what you attached into a folder outside the project, so that it can't be committed by accident. */
export async function saveFiles(dir: string, files: FileLink[], get: Fetch = fetch): Promise<{ paths: string[]; failed: string[] }> {
  const paths: string[] = [];
  const failed: string[] = [];
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const { name, url } of files) {
    const path = freePath(dir, name);
    try {
      const response = await get(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          done(size > MAX_BYTES ? new Error("too large") : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body as ReadableStream), limit, createWriteStream(path, { mode: 0o600, flags: "wx" }));
      paths.push(path);
    } catch {
      await rm(path, { force: true });
      failed.push(name);
    }
  }
  return { paths, failed };
}

export interface Sendable {
  files: { name: string; data: string }[];
  /** The names of those that were there but too much to send. */
  tooLarge: string[];
}

/**
 * Reads the files that an agent's answer links to or shows, since you can't open them from Discord.
 * Pictures and videos may come from its own folder or a temporary one. Anything else needs `any`, and
 * has to be in its folder, because answers about code link to many files that you didn't ask for.
 */
export async function filesIn(text: string, dir: string, any: boolean): Promise<Sendable> {
  const real = (path: string) => realpath(path).catch(() => undefined);
  const own = await real(dir);
  const temporary = await Promise.all([tmpdir(), "/tmp"].map(real));
  const inside = (path: string, folder: string | undefined) => !!folder && path.startsWith(folder + sep);
  const seen = new Set<string>();
  const result: Sendable = { files: [], tooLarge: [] };
  let total = 0;
  for (const link of localLinks(text)) {
    // Resolved first, so that neither ".." nor a symbolic link leads out of the folder.
    const path = (await real(resolve(dir, link))) ?? (await real(resolve(dir, decoded(link))));
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const media = MEDIA.test(path);
    if (!(inside(path, own) && (media || any)) && !(media && temporary.some((folder) => inside(path, folder)))) continue;
    try {
      const info = await stat(path);
      if (!info.isFile() || !info.size) continue; // Discord refuses empty files.
      if (result.files.length === MAX_SENT || total + info.size > MAX_SENT_BYTES) {
        result.tooLarge.push(basename(path));
        continue;
      }
      const data = await readFile(path);
      total += data.length;
      result.files.push({ name: basename(path), data: data.toString("base64") });
    } catch {
      // It is gone or can't be read. The answer still has its name.
    }
  }
  return result;
}

/** Some agents write a space as %20. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** A plain name inside the folder, whatever the attachment was called. */
function freePath(dir: string, name: string): string {
  const safe = name.replace(/[^\w. -]/g, "_").replace(/^[. ]+/, "").slice(-100) || "file";
  let path = join(dir, safe);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${n}-${safe}`);
  return path;
}
