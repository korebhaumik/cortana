import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Claude Code comes with this package, so a new version of it is what brings a new Claude Code. */
export const ADAPTER = "@agentclientprotocol/claude-agent-acp";
const INSTALLED = fileURLToPath(new URL(`../../node_modules/${ADAPTER}/package.json`, import.meta.url));
/** Only finished versions. It ends up in a command that you copy. */
const released = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) });

export interface AdapterVersions {
  installed: string;
  latest: string;
  outdated: boolean;
}

/** Compares Claude's adapter with the newest release on npm. Sends nothing but the package's name. */
export async function adapterVersions(get: (url: string, init: RequestInit) => Promise<Response> = fetch, file = INSTALLED): Promise<AdapterVersions> {
  // Read each time, because an update can change it while Cortana runs.
  const { version: installed } = z.object({ version: z.string() }).parse(JSON.parse(await readFile(file, "utf8")));
  const response = await get(`https://registry.npmjs.org/${ADAPTER}/latest`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`npm answered ${response.status}`);
  const { version: latest } = released.parse(await response.json());
  return { installed, latest, outdated: isNewer(latest, installed) };
}

/** Compares by number, not by spelling. A preview counts as the version it leads to. */
export function isNewer(one: string, other: string): boolean {
  const [a, b] = [one, other].map((version) => version.split("-")[0]!.split(".").map(Number)) as [number[], number[]];
  const n = a.findIndex((part, index) => part !== b[index]);
  return n >= 0 && a[n]! > (b[n] ?? 0);
}

export const updateCommand = `bun update --latest ${ADAPTER}`;
