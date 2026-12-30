#!/usr/bin/env bun
import { runtimeProblem } from "./runtime.ts";

const problem = runtimeProblem();
if (problem) {
  console.error(problem);
  process.exit(1);
}
// Loaded only now, because an older Bun can't load the rest and wouldn't say why.
await import("./main.ts");
