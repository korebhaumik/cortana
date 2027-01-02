import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ReleaseAnswer } from "../protocol.ts";
import { repoOf } from "./pull-request.ts";

const run = promisify(execFile);

/** The latest release of a project on GitHub, apart from drafts and prereleases. */
export async function latestRelease(cwd: string, gh = "gh"): Promise<ReleaseAnswer> {
  const { stdout: origin } = await run("git", ["config", "--get", "remote.origin.url"], { cwd, timeout: 10_000 }).catch(() => ({ stdout: "" }));
  const repo = repoOf(origin.trim());
  if (!repo) return { problem: "the project has no GitHub remote" };
  try {
    const { stdout } = await run(gh, ["release", "view", "--repo", repo, "--json", "tagName,publishedAt"], { cwd, timeout: 15_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    const { tagName, publishedAt } = JSON.parse(stdout) as { tagName: string; publishedAt: string };
    const at = Date.parse(publishedAt);
    // Cortana reads the tag, so it can only be something that looks like one.
    return { ...(at ? { at } : {}), ...(/^[\w.+@/-]{1,60}$/.test(tagName) ? { tag: tagName } : {}) };
  } catch (error) {
    // Either there is none yet, or gh is offline, signed out or missing.
    return /release not found/i.test((error as { stderr?: string }).stderr ?? "") ? {} : { unsure: true };
  }
}
