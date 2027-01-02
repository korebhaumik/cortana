import { execFile, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Without this, gh could wait for an answer that nobody gives. */
export const ghEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GH_PROMPT_DISABLED: "1" });

/** Runs the GitHub tool and returns what it says. Tests replace the program. */
export async function runGh(args: string[], { program = "gh", ...options }: Pick<ExecFileOptions, "cwd" | "timeout" | "maxBuffer" | "signal"> & { program?: string | undefined }): Promise<string> {
  const { stdout } = await run(program, args, { ...options, env: ghEnv() });
  return stdout;
}
