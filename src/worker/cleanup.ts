import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { git } from "./git.ts";

const run = promisify(execFile);

/** Why a worktree has to stay, or undefined if nothing is lost without it. */
export async function reasonToKeep({ path, branch, base }: { path: string; branch: string | null; base: string | null }): Promise<string | undefined> {
  try {
    // Named in full, because your Git settings can hide untracked files.
    if (await git(path, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) return "has uncommitted changes";
    // A review has no commits of its own, so the author's branch is enough for it.
    const [tips, safe] = branch ? [["HEAD", `refs/heads/${branch}`], ["--remotes", ...(base ? [base] : [])]] : [["HEAD"], ["--branches", "--remotes"]];
    if (Number(await git(path, "rev-list", "--count", ...tips, "--not", ...safe))) return "has commits that aren't pushed";
    return undefined;
  } catch {
    return "couldn't be checked";
  }
}

/** Removes a worktree and says which commit it was at. Git refuses if something in it changed after all. */
export async function removeTree(path: string): Promise<string> {
  const head = await git(path, "rev-parse", "HEAD");
  const repo = await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir");
  await git(repo, "worktree", "remove", path);
  return head;
}

/** Brings a removed worktree back at the same place, since the agent's session belongs to that folder. */
export async function restoreTree(repo: string, path: string, branch: string | null, commit: string | null): Promise<void> {
  if (existsSync(path)) return;
  const at = branch ? `refs/heads/${branch}` : commit;
  if (!at || !(await git(repo, "rev-parse", "--verify", "--quiet", `${at}^{commit}`).catch(() => ""))) {
    throw new Error(branch ? `Its worktree was removed and its branch ${branch} no longer exists, so this can't go on.` : "The copy it looked at was removed. Start a new review.");
  }
  await git(repo, "worktree", "add", ...(branch ? [path, branch] : ["--detach", path, commit!]));
}

/**
 * Changes when a file, or anything in a folder, is edited, replaced, added or removed. Undefined if it can't be read.
 * The time of its last change of any kind counts too, since tools can put back the one of its last edit.
 * macOS may also move that when you only open a file, which then stays for no reason. That is the safer mistake.
 */
export async function stampOf(path: string): Promise<string | undefined> {
  const hash = createHash("sha256");
  const add = async (at: string): Promise<void> => {
    const info = await lstat(at, { bigint: true }); // A link counts as itself, since only the link would be removed.
    const folder = info.isDirectory();
    hash.update(JSON.stringify(folder ? [at] : [at, `${info.ino}`, `${info.size}`, `${info.mtimeNs}`, `${info.ctimeNs}`]));
    if (folder) for (const name of (await readdir(at)).sort()) await add(join(at, name));
  };
  try {
    await add(path);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

/** How much space each folder or file takes up. Files that share their contents count in full. */
export async function sizesOf(paths: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (let n = 0; n < paths.length; n += 50) {
    // It also fails if one file can't be read, and still gives the sizes.
    const { stdout } = await run("du", ["-sk", "--", ...paths.slice(n, n + 50)], { maxBuffer: 16 * 1024 * 1024 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
    for (const [, size, path] of stdout.matchAll(/^(\d+)\t(.*)$/gm)) sizes.set(path!, Number(size) * 1024);
  }
  return sizes;
}
