import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FileLink } from "../protocol.ts";

export interface Picture {
  data: string;
  mimeType: string;
}
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_DOWNLOAD = 25 * 1024 * 1024;
/** Models refuse larger ones, so those are scaled down first. */
const MAX_BYTES = 3.5 * 1024 * 1024;

/** Downloads a picture so that Cortana can see it. Undefined if it isn't one, or can't be read. */
export async function readPicture({ name, url }: FileLink, get: Fetch = fetch): Promise<Picture | undefined> {
  if (!/\.(png|jpe?g|gif|webp|heic)$/i.test(name)) return undefined;
  try {
    let bytes = await download(url, get);
    if (!typeOf(bytes) || bytes.length > MAX_BYTES) bytes = await shrink(bytes);
    const mimeType = typeOf(bytes);
    return mimeType && bytes.length <= MAX_BYTES ? { data: bytes.toString("base64"), mimeType } : undefined;
  } catch {
    return undefined;
  }
}

export async function download(url: string, get: Fetch = fetch): Promise<Buffer> {
  const response = await get(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > MAX_DOWNLOAD) throw new Error("larger than 25 MB");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD) throw new Error("larger than 25 MB");
  return bytes;
}

/** Goes by the contents, since a name can say anything. */
function typeOf(bytes: Buffer): string | undefined {
  const start = bytes.toString("latin1", 0, 12);
  if (start.startsWith("\x89PNG")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("GIF8")) return "image/gif";
  if (start.startsWith("RIFF") && start.endsWith("WEBP")) return "image/webp";
  return undefined;
}

/** Uses the converter that comes with macOS. */
async function shrink(bytes: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "cortana-picture-"));
  try {
    const [from, to] = [join(dir, "from"), join(dir, "to.jpg")];
    await writeFile(from, bytes, { mode: 0o600 });
    await promisify(execFile)("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", "2000", from, "--out", to], { timeout: 20_000 });
    return await readFile(to);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
