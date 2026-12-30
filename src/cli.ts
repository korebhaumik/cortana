#!/usr/bin/env bun
import { homeDir, runtimeProblem } from "./runtime.ts";

const problem = runtimeProblem();
if (problem) {
  console.error(problem);
  process.exit(1);
}
const [command = "", ...rest] = process.argv.slice(2);
if (["hub", "worker"].includes(command) && !rest.length) await runCompiled(command);
// Loaded only now, because an older Bun can't load the rest and wouldn't say why.
await import("./main.ts");

/** Turns this process into the compiled program, if there is one. Returns if plain Bun has to do it. */
async function runCompiled(role: string): Promise<void> {
  const { Build } = await import("./compiled.ts");
  const build = new Build({ dir: homeDir("build") });
  const compiled = build.command("main", role);
  try {
    // The process stays the same one, so launchd still knows it.
    if (compiled) process.execve!(compiled.command, [compiled.command, ...compiled.args], process.env);
  } catch (error) {
    return console.error(`The compiled ${role} didn't start, so it runs with plain Bun: ${error instanceof Error ? error.message : error}`);
  }
  if (build.exists) console.log(`Cortana or Bun changed since Cortana was compiled, so the ${role} runs with plain Bun. To compile it again, run: bun run cortana restart`);
}
