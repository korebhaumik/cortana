import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false);

/** The commit new work starts from: the configured base, else the repo's main branch. */
async function baseCommit(repo: string, configured?: string): Promise<string> {
  const candidates = configured ? [configured] : ["origin/HEAD", "main", "master", "HEAD"];
  for (const name of candidates) {
    const ref = `${name}^{commit}`;
    if (await succeeds(git(repo, "rev-parse", "--verify", "--quiet", ref))) return git(repo, "rev-parse", ref);
  }
  throw new Error(configured ? `base branch "${configured}" does not exist` : "the project has no commits yet");
}

export interface Worktree {
  path: string;
  branch: string;
  base: string;
}

export async function createWorktree(repo: string, path: string, wanted: string, baseRef?: string): Promise<Worktree> {
  const base = await baseCommit(repo, baseRef);
  let branch = wanted;
  for (let n = 2; await succeeds(git(repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)); n++) {
    branch = `${wanted}-${n}`;
  }
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "-b", branch, path, base);
  return { path, branch, base };
}

/** A copy to look at, on no branch, so that nothing the author does meanwhile changes it. */
export async function createReviewTree(repo: string, path: string, branch?: string, baseRef?: string): Promise<{ path: string; base: string }> {
  const base = await baseCommit(repo, baseRef);
  const head = branch ? await refOf(repo, branch) : base;
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "--detach", path, head);
  return { path, base: await git(repo, "merge-base", base, head) };
}

export interface WorkSummary {
  commits: number;
  files: string[];
  uncommitted: number;
}

/** The branch's changes as text, unless they are too large to send. */
export async function diffOf({ path, branch, base }: Worktree, max = 1_000_000): Promise<string | undefined> {
  const diff = await git(path, "diff", "--no-color", "--no-ext-diff", `${base}...refs/heads/${branch}`).catch(() => "");
  return diff && diff.length <= max ? `${diff}\n` : undefined;
}

/** Moves a review's copy to where the branch is now, and says where it was. */
export async function moveReviewTree(path: string, branch: string): Promise<{ from: string; to: string }> {
  const from = await git(path, "rev-parse", "HEAD");
  await git(path, "checkout", "--quiet", "--detach", await refOf(path, branch));
  return { from, to: await git(path, "rev-parse", "HEAD") };
}

async function refOf(repo: string, branch: string): Promise<string> {
  const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  const found = (await Promise.all(refs.map((ref) => succeeds(git(repo, "show-ref", "--verify", "--quiet", ref))))).indexOf(true);
  if (found < 0) throw new Error(`There is no branch called "${branch}" on this Mac.`);
  return refs[found]!;
}

export async function summarize({ path, branch, base }: Worktree): Promise<WorkSummary> {
  const ref = `refs/heads/${branch}`;
  const lines = (text: string) => text.split("\n").filter(Boolean);
  return {
    commits: Number(await git(path, "rev-list", "--count", `${base}..${ref}`)),
    files: lines(await git(path, "diff", "--name-only", `${base}...${ref}`)),
    uncommitted: lines(await git(path, "status", "--porcelain")).length,
  };
}
