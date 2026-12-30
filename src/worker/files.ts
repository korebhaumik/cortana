import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { FileLink } from "../protocol.ts";

const MAX_BYTES = 25 * 1024 * 1024;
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

/** A plain name inside the folder, whatever the attachment was called. */
function freePath(dir: string, name: string): string {
  const safe = name.replace(/[^\w. -]/g, "_").replace(/^[. ]+/, "").slice(-100) || "file";
  let path = join(dir, safe);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${n}-${safe}`);
  return path;
}
