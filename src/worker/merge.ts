import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { clip, redactor } from "../hub/text.ts";
import { MERGE_METHODS, type MergeMethod, type PullAnswer, type PullChange, type PullDetails } from "../protocol.ts";

const run = promisify(execFile);

export interface PullOptions {
  url: string;
  /** The task's branch in the project on this Mac, to notice work that GitHub doesn't have. */
  local?: { repo: string; branch: string } | undefined;
  gh?: string | undefined;
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const FLAGS = { SQUASH: "--squash", MERGE: "--merge", REBASE: "--rebase" } as const;
const FIELDS = "title,state,isDraft,baseRefName,headRefOid,mergeable,statusCheckRollup,reviewDecision";

/** A pull request as GitHub has it now, with what you should know before you merge it. */
export async function lookAtPull(options: PullOptions): Promise<PullAnswer> {
  try {
    return { pull: await look(options) };
  } catch (error) {
    return { problem: explain(error) };
  }
}

/**
 * Marks a pull request as ready, or merges it. It only merges the commit that you saw, and never
 * past the rules of the repository.
 */
export async function changePull(options: PullOptions, change: PullChange): Promise<PullAnswer> {
  let problem: string | undefined;
  try {
    const now = await look(options);
    if (now.state !== "OPEN") return { pull: now };
    if (change.does === "merge" && now.head !== change.head) return { pull: now, problem: "it has new commits since you looked. Press Merge again to see them" };
    if (now.draft) await github(options, "pr", "ready", options.url);
    if (change.does === "merge") await github(options, "pr", "merge", options.url, FLAGS[change.method], "--match-head-commit", change.head);
  } catch (error) {
    problem = explain(error);
  }
  // Also after a failure, since it may have become ready but not merged.
  const { pull } = await lookAtPull(options);
  return { ...(pull && { pull }), ...(problem && { problem }) };
}

async function look(options: PullOptions): Promise<PullDetails> {
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(options.url)?.[1];
  if (!repo) throw new Error("that isn't a pull request on GitHub");
  const [pull, about] = await Promise.all([
    github(options, "pr", "view", options.url, "--json", FIELDS).then(JSON.parse),
    github(options, "repo", "view", repo, "--json", "defaultBranchRef,squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod").then(JSON.parse),
  ]);
  // Actions report a status and a conclusion, other services only a state.
  const checks = ((pull.statusCheckRollup ?? []) as { status?: string; conclusion?: string; state?: string }[]).map(({ status, conclusion, state }) =>
    FAILED.has(conclusion || state || "") ? "failed" : (status ? status !== "COMPLETED" : state === "PENDING" || state === "EXPECTED") ? "running" : "passed",
  );
  const allowed: Record<MergeMethod, unknown> = { SQUASH: about.squashMergeAllowed, MERGE: about.mergeCommitAllowed, REBASE: about.rebaseMergeAllowed };
  const usual = about.viewerDefaultMergeMethod as MergeMethod;
  return {
    title: String(pull.title),
    state: pull.state,
    draft: !!pull.isDraft,
    base: String(pull.baseRefName),
    toMain: pull.baseRefName === about.defaultBranchRef?.name,
    head: String(pull.headRefOid),
    conflicts: pull.mergeable === "CONFLICTING",
    checks: { failed: checks.filter((check) => check === "failed").length, running: checks.filter((check) => check === "running").length, all: checks.length },
    ...(pull.reviewDecision === "CHANGES_REQUESTED" || pull.reviewDecision === "REVIEW_REQUIRED" ? { review: pull.reviewDecision } : {}),
    method: allowed[usual] ? usual : (MERGE_METHODS.find((method) => allowed[method]) ?? "MERGE"),
    unpublished: await unpublished(options, String(pull.headRefOid)),
  };
}

/** How many commits of the task GitHub lacks. None if that can't be told, such as when you pushed there yourself. */
async function unpublished({ local }: PullOptions, head: string): Promise<number> {
  if (!local) return 0;
  try {
    const { stdout } = await run("git", ["rev-list", "--count", `${head}..refs/heads/${local.branch}`], { cwd: local.repo, timeout: 10_000 });
    return Number(stdout) || 0;
  } catch {
    return 0;
  }
}

async function github({ gh = "gh" }: PullOptions, ...args: string[]): Promise<string> {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1" };
  return (await run(gh, args, { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
}

function explain(error: unknown): string {
  const { code, stderr, message } = error as { code?: unknown; stderr?: string; message?: string };
  if (code === "ENOENT") return "the GitHub tool gh isn't installed on this Mac";
  const text = redactor([])((stderr || message || "unknown error").trim());
  // gh goes on to suggest ways around the rules, which Cortana doesn't take.
  if (/policy prohibits/i.test(text)) return "the repository's rules don't allow it yet. A required check or review may be missing";
  return clip(text.replace(/\s+/g, " "), 300);
}
