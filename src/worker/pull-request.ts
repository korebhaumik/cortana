import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { clip, redactor } from "../hub/text.ts";
import type { PullState } from "../protocol.ts";
import type { Worktree } from "./git.ts";

const run = promisify(execFile);

export interface PullRequestOptions {
  tree: Worktree;
  /** The project's own base branch, if it isn't the repository's default. */
  base?: string | undefined;
  /** The earlier work that this branch was started on. Its own changes are then shown against that. */
  on?: { branch: string; pr?: string | undefined } | undefined;
  /** The pull request this task opened earlier. */
  earlier?: PullRequest | undefined;
  /** Writes the title and description. Only asked for when they are needed. */
  describe(): Promise<string>;
  /** Checked just before anything leaves this Mac. */
  cancelled(): boolean;
  gh?: string;
}

export interface PullRequest {
  url: string;
  /** The description as we wrote it, to notice when you changed it. */
  body?: string | undefined;
}

/** Why there is no pull request, in words for you. */
class Reason extends Error {}

/**
 * Pushes a task's branch and opens a draft pull request, or updates the one it has. It never pushes
 * to the base branch, never with force, and never commits that only exist on this Mac by accident.
 */
export async function openPullRequest(options: PullRequestOptions): Promise<Partial<PullRequest> & { note?: string }> {
  try {
    return await open(options);
  } catch (error) {
    if (error instanceof Reason) return { note: error.message };
    const { stderr, message } = error as { stderr?: string; message?: string };
    const line = (stderr || message || "unknown error").trim().split("\n").filter(Boolean).at(-1)!;
    return { note: clip(redactor([])(line), 300) };
  }
}

/** Whether a pull request was merged, as far as GitHub can say. */
export async function isMerged(cwd: string, url: string, gh = "gh"): Promise<boolean> {
  try {
    const { stdout } = await run(gh, ["pr", "view", url, "--json", "state"], { cwd, timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    return JSON.parse(stdout).state === "MERGED";
  } catch {
    return false;
  }
}

/** The repository that a remote's address stands for, such as me/demo. Undefined if it isn't on GitHub. */
export const repoOf = (origin: string): string | undefined =>
  /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1];

async function open({ tree, base: configured, on, earlier, describe, cancelled, gh: program = "gh" }: PullRequestOptions): Promise<PullRequest> {
  const { path: cwd, branch, base: start } = tree;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  const call = async (command: string, args: string[]) =>
    (await run(command, args, { cwd, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
  const git = (...args: string[]) => call("git", args);
  const gh = (...args: string[]) =>
    call(program, args).catch((error: { code?: unknown }) => {
      throw error.code === "ENOENT" ? new Reason("the GitHub tool gh isn't installed on this Mac") : error;
    });
  const contains = (tip: string, commit: string) => git("merge-base", "--is-ancestor", commit, tip).then(() => true, () => false);

  const origin = await git("config", "--get", "remote.origin.url").catch(() => "");
  const repo = repoOf(origin);
  if (!repo) throw new Reason("the project has no GitHub remote");

  const about = JSON.parse(await gh("repo", "view", repo, "--json", "defaultBranchRef,viewerPermission"));
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(about.viewerPermission)) throw new Reason(`your GitHub account can't push to ${repo}`);
  const main = configured?.replace(/^origin\//, "") ?? String(about.defaultBranchRef?.name);
  // Once that work is merged or its branch is gone, the pull request goes to the usual base.
  const below = on && (!on.pr || JSON.parse(await gh("pr", "view", on.pr, "--json", "state")).state === "OPEN") && (await git("ls-remote", "origin", `refs/heads/${on.branch}`)) ? on : undefined;
  const base = below?.branch ?? main;
  if (branch === main || branch === base || branch === about.defaultBranchRef?.name) throw new Reason(`I never push to ${branch}`);

  let untouched = false;
  if (earlier) {
    const { state, body } = JSON.parse(await gh("pr", "view", earlier.url, "--json", "state,body"));
    untouched = !!earlier.body && same(String(body), earlier.body);
    if (state !== "OPEN") throw new Reason(`its pull request is already ${String(state).toLowerCase()}, so the new commits stay on this Mac: ${earlier.url}`);
  }

  await git("fetch", "--quiet", "--no-tags", "origin", `refs/heads/${base}`);
  if (!(await contains("FETCH_HEAD", start))) {
    if (on) throw new Reason(`it builds on ${on.branch}, and GitHub doesn't have that work in the same form, so this would show it all again`);
    throw new Reason(`your local ${base} has commits that aren't on GitHub, and a pull request would publish them`);
  }
  const ours = await git("rev-parse", `refs/heads/${branch}`);
  const theirs = (await git("ls-remote", "origin", `refs/heads/${branch}`)).split(/\s/)[0];
  if (theirs && !(await contains(ours, theirs))) throw new Reason(`GitHub already has a different branch called ${branch}`);

  // Every commit counts, since a key that a later commit removes would still be published.
  const published = await git("log", "-p", "--no-color", "--no-ext-diff", `${start}..${ours}`);
  if (redactor([])(published) !== published) throw new Reason("the commits seem to contain a key or token, so I didn't push them. Check the branch first");

  const known: PullRequest | undefined = earlier ?? JSON.parse(await gh("pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "url"))[0];
  // A description that you changed on GitHub stays yours.
  const text = !known || (untouched && theirs !== ours) ? await describe() : "";
  if (cancelled()) throw new Reason("the task was stopped");
  if (theirs !== ours) await git("push", "--quiet", "origin", `${ours}:refs/heads/${branch}`);
  const parsed = parse(text);
  const depends = below ? `## Depends on\n${below.pr ?? `\`${below.branch}\``}` : "";
  const written = parsed && { ...parsed, body: [parsed.body, depends].filter(Boolean).join("\n\n") };
  if (known) {
    if (!written) return { url: known.url, body: known.body };
    await gh("pr", "edit", known.url, "--title", written.title, "--body", written.body);
    return { url: known.url, body: written.body };
  }

  const { title, body } = written ?? { title: await git("log", "--reverse", "--format=%s", `${start}..${ours}`).then((all) => all.split("\n")[0]!), body: depends };
  const made = await gh("pr", "create", "--draft", "--repo", repo, "--head", branch, "--base", base, "--title", title, "--body", body);
  const url = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(made)?.[0];
  if (!url) throw new Error("gh didn't say where the pull request is");
  return { url, body };
}

/** Whether pull requests are still open. Leaves out those that GitHub doesn't answer for. */
export async function pullStates(urls: string[], gh = "gh"): Promise<PullState[]> {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1" };
  const states: PullState[] = [];
  const left = [...new Set(urls)];
  const look = async () => {
    for (let url = left.shift(); url; url = left.shift()) {
      try {
        const { stdout } = await run(gh, ["pr", "view", url, "--json", "state,closedAt"], { env, timeout: 10_000 });
        const { state, closedAt } = JSON.parse(stdout) as { state: string; closedAt: string | null };
        states.push(state === "OPEN" ? { url } : { url, ended: Date.parse(closedAt ?? "") || Date.now(), merged: state === "MERGED" });
      } catch {
        // Offline, signed out or without access. The hub says that it couldn't be checked.
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, look));
  return states;
}

const same = (a: string, b: string) => a.replaceAll("\r", "").trim() === b.trim();

export const DESCRIBE = `Your work is committed. Now write the title and description for its pull request, covering everything on the branch as it is now. Don't change, commit or push anything.

- Title: \`type(scope): summary\`, in the imperative, lowercase, no full stop, 72 characters at most.
- Description: if the repository has a pull request template, follow it. Otherwise use the headings What, Why, Changes (3 to 6 bullets) and Testing.
- Keep it to 250 words of plain language. Describe behaviour and motivation, not a list of files. Don't paste code or logs.
- Say clearly if the reviewer has to do something, such as a migration or a new setting.
- Only claim checks that you really ran.
- Don't mention AI, agents or tools, and add no attribution.

Reply with only the title on the first line, then an empty line, then the description.`;

/** The title and description, without any attribution that slipped in. */
export function parse(reply: string): { title: string; body: string } | undefined {
  const lines = redactor([])(reply)
    .replace(/^\s*```\w*\n([^]*?)\n```\s*$/, "$1")
    .split("\n")
    .filter((line) => !/^\W*(co-authored-by:|generated (with|by)\b|🤖)/i.test(line));
  const first = lines.findIndex((line) => line.trim());
  const title = lines[first]?.trim().replace(/^(#+\s*|\**title:?\**\s*)/i, "").replace(/^[`*]+|[`*]+$/g, "").trim();
  // Anything else is conversation, not a title.
  if (!title || title.length > 120 || !/^[a-z]+(\([^)]+\))?!?: \S/.test(title)) return undefined;
  return { title, body: lines.slice(first + 1).join("\n").trim() };
}
