import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { FileLink } from "../protocol.ts";
import { download, type Fetch } from "./images.ts";
import { spoken, withNames } from "./names.ts";

/** Something you said that is already here. */
export interface Recording {
  name: string;
  bytes: Uint8Array;
}

/** Returns the words in a recording, listening for these names. Fails with a reason that can be shown to you. */
export type Transcribe = (file: FileLink | Recording, names?: string[]) => Promise<string>;

export class NoWords extends Error {}

/** The kinds that macOS can read. Discord's voice messages are .ogg files. */
export const isRecording = ({ name }: FileLink) => /\.(ogg|oga|opus|mp3|m4a|aac|wav|aiff?|caf|flac)$/i.test(name);

/** Uses the speech model that comes with macOS, so a recording goes nowhere but this Mac. */
export function transcriber(program: () => Promise<string>, get?: Fetch): Transcribe {
  return async (recording, names = []) => {
    const { name } = recording;
    const bytes =
      "bytes" in recording
        ? recording.bytes
        : await download(recording.url, get).catch((error: Error) => {
            throw new Error(`the recording couldn't be downloaded (${error.message})`);
          });
    const command = await program();
    const dir = await mkdtemp(join(tmpdir(), "cortana-voice-"));
    try {
      const file = join(dir, `recording${extname(name)}`);
      await writeFile(file, bytes, { mode: 0o600 });
      // The first recording can take longer, while macOS fetches the model for your language.
      const { stdout } = await promisify(execFile)(command, [file, ...names.map(spoken).filter(Boolean)], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }).catch(
        (error: { killed?: boolean; stderr?: string }) => {
          throw new Error(error.killed ? "it took longer than 5 minutes" : error.stderr?.trim() || "the transcriber stopped unexpectedly");
        },
      );
      const [plain = "", hinted] = stdout.trim().split("\u001e");
      const text = hinted === undefined ? plain.trim() : withNames(plain.trim(), hinted, names);
      if (!text) throw new NoWords("there are no words in it");
      // "Yes." has to count as the answer "Yes".
      return /^[^.!?]*\.$/.test(text) ? text.slice(0, -1) : text;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
