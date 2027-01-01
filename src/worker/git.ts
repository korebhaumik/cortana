import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** Long enough for a slow connection, without holding up other tasks for minutes. */
const FETCH_MS = 60_000;

const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false);

const isCommit = (repo: string, ref: string) => succeeds(git(repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`));

/**
 * Gets a branch as it is on the remote now. It only moves origin/<branch>, never your own branch or
 * files. False if the remote couldn't be reached. A project or branch without a remote is fine.
 */
async function fetchBranch(repo: string, branch: string): Promise<boolean> {
  if (!(await succeeds(git(repo, "config", "--get", "remote.origin.url")))) return true;
  const quietly = ["--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules"];
  try {
    await run("git", ["fetch", ...quietly, "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: repo,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      timeout: FETCH_MS,
    });
    return true;
  } catch (error) {
    return /couldn't find remote ref/.test(String((error as { stderr?: string }).stderr));
  }
}

/** Your own branch, unless the remote's has everything that is on it and more. */
async function latestOf(repo: string, branch: string): Promise<string> {
  const [ours, theirs] = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  if (!(await isCommit(repo, theirs))) return ours;
  const behind = !(await isCommit(repo, ours)) || (await succeeds(git(repo, "merge-base", "--is-ancestor", ours, theirs)));
  return behind ? theirs : ours;
}

/** The commit new work starts from: the latest of the configured base, else of the repo's main branch. */
async function startingPoint(repo: string, configured?: string): Promise<{ base: string; stale: boolean }> {
  const main = configured ?? (await git(repo, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").catch(() => undefined));
  const locals = await Promise.all(["main", "master"].map(async (name) => ((await isCommit(repo, `refs/heads/${name}`)) ? name : undefined)));
  const name = main ?? locals.find(Boolean);
  const stale = !!name && !(await fetchBranch(repo, name.replace(/^origin\//, "")));
  // A base without "origin/" is your own branch, which may have commits that aren't on the remote.
  if (name && !name.startsWith("origin/")) {
    const latest = await latestOf(repo, name);
    if (await isCommit(repo, latest)) return { base: await git(repo, "rev-parse", `${latest}^{commit}`), stale };
  }
  return { base: await baseCommit(repo, configured), stale };
}

/** What this Mac has, without looking at the remote. */
async function baseCommit(repo: string, configured?: string): Promise<string> {
  const candidates = configured ? [configured] : ["origin/HEAD", "main", "master", "HEAD"];
  for (const name of candidates) {
    if (await isCommit(repo, name)) return git(repo, "rev-parse", `${name}^{commit}`);
  }
  throw new Error(configured ? `base branch "${configured}" does not exist` : "the project has no commits yet");
}

export interface Worktree {
  path: string;
  branch: string;
  base: string;
}

/** Whether the remote couldn't be reached, so that the copy may be older than what is there. */
export interface Freshness {
  stale: boolean;
}

/** With the branch of earlier work, it starts there, unless the base has all of that already. */
export async function createWorktree(repo: string, path: string, wanted: string, baseRef?: string, on?: string): Promise<Worktree & Freshness & { stacked: boolean }> {
  const { base: main, stale } = await startingPoint(repo, baseRef);
  if (on && !(await isCommit(repo, `refs/heads/${on}`))) throw new Error(`This builds on the branch ${on}, which no longer exists on this Mac.`);
  const stacked = !!on && !(await succeeds(git(repo, "merge-base", "--is-ancestor", `refs/heads/${on}`, main)));
  const base = stacked ? await git(repo, "rev-parse", `refs/heads/${on}^{commit}`) : main;
  let branch = wanted;
  for (let n = 2; await succeeds(git(repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)); n++) {
    branch = `${wanted}-${n}`;
  }
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "-b", branch, path, base);
  return { path, branch, base, stale, stacked };
}

/** Where a branch now parts from the one it was started on, which moves when that one is merged into it. */
export async function partsFrom({ path, branch, base }: Worktree, on: string): Promise<string> {
  const [tip, shared] = await Promise.all([git(path, "rev-parse", `refs/heads/${branch}`), git(path, "merge-base", `refs/heads/${on}`, `refs/heads/${branch}`)]).catch(() => []);
  // If the other branch has all of this one, there would be nothing left to show.
  return shared && shared !== tip ? shared : base;
}

/** The latest commit of the base on GitHub that the branch has, so that what was merged in from there doesn't count as its own work. */
export async function mergedUpTo({ path, branch, base }: Worktree, into: string): Promise<string> {
  const [tip, shared] = await Promise.all([git(path, "rev-parse", `refs/heads/${branch}`), git(path, "merge-base", `refs/remotes/origin/${into}`, `refs/heads/${branch}`)]).catch(() => []);
  // If the base has all of this branch, there would be nothing left to show.
  return shared && shared !== tip && (await succeeds(git(path, "merge-base", "--is-ancestor", base, shared))) ? shared : base;
}

/** What a review looks at. A task's branch is made on this Mac. Any other may have newer commits on the remote. */
export interface Reviewed {
  branch: string;
  own: boolean;
}

/** A copy to look at, on no branch, so that nothing the author does meanwhile changes it. */
export async function createReviewTree(repo: string, path: string, reviewed?: Reviewed, baseRef?: string): Promise<{ path: string; base: string } & Freshness> {
  const start = await startingPoint(repo, baseRef);
  const { base } = start;
  const { ref: head, stale } = reviewed ? await tipOf(repo, reviewed) : { ref: base, stale: false };
  await mkdir(dirname(path), { recursive: true });
  await git(repo, "worktree", "add", "--detach", path, head);
  return { path, base: await git(repo, "merge-base", base, head), stale: start.stale || stale };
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
export async function moveReviewTree(path: string, reviewed: Reviewed): Promise<{ from: string; to: string } & Freshness> {
  const from = await git(path, "rev-parse", "HEAD");
  const { ref, stale } = await tipOf(path, reviewed);
  await git(path, "checkout", "--quiet", "--detach", ref);
  return { from, to: await git(path, "rev-parse", "HEAD"), stale };
}

async function tipOf(repo: string, { branch, own }: Reviewed): Promise<{ ref: string } & Freshness> {
  const stale = !own && !(await fetchBranch(repo, branch));
  const ref = own ? `refs/heads/${branch}` : await latestOf(repo, branch);
  if (!(await isCommit(repo, ref))) throw new Error(`There is no branch called "${branch}" on this Mac${own ? "" : " or its remote"}.`);
  return { ref, stale };
}

/**
 * The files that the branch's own commits added or changed since then. What came from the remote or
 * from the branch `on`, which this one was started on, isn't its own, even without a merge commit.
 */
export async function ownFiles({ path, branch }: Worktree, since: string, on?: string | null): Promise<string[]> {
  const names = await git(path, "log", "--first-parent", "--no-merges", "--diff-filter=d", "--name-only", "--format=", `${since}..refs/heads/${branch}`, "--not", "--remotes", ...(on ? [`refs/heads/${on}`] : [])).catch(() => "");
  return [...new Set(names.split("\n").filter(Boolean))];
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
