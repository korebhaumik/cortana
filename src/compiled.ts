import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AGENTS, type AgentCommand, type AgentId } from "./agents/commands.ts";
import { withBun } from "./runtime.ts";

const run = promisify(execFile);
const RUN = "--aot-program-file";
const PROGRAMS = {
  main: "src/main.ts",
  "tool-server": "src/hub/tool-server.ts",
  // Starts Claude Code for each of its sessions.
  "claude-adapter": "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
} as const;
export type Program = keyof typeof PROGRAMS;

/** What a program was made from. It must all be the same when the program is used. */
interface Stamp {
  files: string[];
  size: number;
  fingerprint: string;
}

const TRANSCRIBER = "src/hub/transcribe.swift";

export interface BuildOptions {
  /** Where the compiled programs are kept. */
  dir: string;
  /** The folder with Cortana's code. */
  root?: string;
  bun?: string;
}

/**
 * Cortana's programs as machine code, which start faster and use less memory. Bun runs them even if
 * the code has changed since, so they are used only while everything they were made from is the same.
 */
export class Build {
  readonly #dir: string;
  readonly #root: string;
  readonly #bun: string;
  #transcriber: Promise<string> | undefined;

  constructor({ dir, root = fileURLToPath(new URL("..", import.meta.url)), bun = process.execPath }: BuildOptions) {
    this.#dir = dir;
    this.#root = resolve(root);
    this.#bun = bun;
  }

  /** Whether there is one at all, even if it is out of date. */
  get exists(): boolean {
    return existsSync(this.#stamp("main"));
  }

  remove(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }

  /** Until this has worked, plain Bun is used. Programs that already run carry on with their old files. */
  async make(): Promise<void> {
    const fresh = join(this.#dir, "new");
    const names = Object.keys(PROGRAMS) as Program[];
    for (const name of names) rmSync(this.#stamp(name), { force: true });
    rmSync(fresh, { recursive: true, force: true });
    mkdirSync(fresh, { recursive: true, mode: 0o700 });
    try {
      const stamps = await Promise.all(names.map((name) => this.#compile(name, join(fresh, name))));
      names.forEach((name, n) => {
        // Writing over a file would break a program that runs from it. Moving a new one there doesn't.
        renameSync(join(fresh, name), this.#file(name));
        writeFileSync(join(fresh, "stamp"), JSON.stringify(stamps[n]));
        renameSync(join(fresh, "stamp"), this.#stamp(name));
      });
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }

  /** How to run the compiled program, or undefined if there is none or anything has changed since. */
  command(name: Program, ...args: string[]): { command: string; args: string[] } | undefined {
    try {
      const { files, size, fingerprint } = JSON.parse(readFileSync(this.#stamp(name), "utf8")) as Stamp;
      if (statSync(this.#file(name)).size !== size || this.#fingerprint(files) !== fingerprint) return undefined;
      return { command: this.#bun, args: [RUN, this.#file(name), ...args] };
    } catch {
      return undefined; // Never built, or a file is gone.
    }
  }

  /** How to run the program: compiled if possible, or else with plain Bun. */
  start(name: Program, ...args: string[]): { command: string; args: string[] } {
    return this.command(name, ...args) ?? withBun(join(this.#root, PROGRAMS[name]), ...args);
  }

  /** The agents, with Claude's adapter compiled. It is checked for each session, because an update can change it. */
  agents(): Record<AgentId, AgentCommand> {
    const claude = () => ({ ...AGENTS.claude, ...this.start("claude-adapter") });
    return {
      ...AGENTS,
      get claude() {
        return claude();
      },
    };
  }

  /** The program that turns speech into text, compiled when it is first needed. */
  transcriber(): Promise<string> {
    return (this.#transcriber ??= this.#compileSwift().catch((error: unknown) => {
      this.#transcriber = undefined; // You may fix the cause without a restart.
      throw error;
    }));
  }

  async #compileSwift(): Promise<string> {
    const source = readFileSync(join(this.#root, TRANSCRIBER));
    // Its name says what it was made from, so an old one is never taken for the current one.
    const name = `transcribe-${createHash("sha256").update(process.arch).update(source).digest("hex").slice(0, 16)}`;
    const file = join(this.#dir, name);
    if (existsSync(file)) return file;
    // Without the tools, macOS would open a window that offers to install them.
    await run("/usr/bin/xcode-select", ["-p"]).catch(() => {
      throw new Error("this Mac needs Apple's command line tools for that. Run: xcode-select --install");
    });
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const fresh = `${file}.${process.pid}`;
    try {
      await run("/usr/bin/xcrun", ["swiftc", "-parse-as-library", "-O", join(this.#root, TRANSCRIBER), "-o", fresh], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
      renameSync(fresh, file);
    } catch {
      throw new Error("the transcriber couldn't be compiled. It needs macOS 26 and Xcode 26 or its command line tools, or later versions");
    } finally {
      rmSync(fresh, { force: true });
    }
    for (const old of readdirSync(this.#dir)) if (/^transcribe-[0-9a-f]{16}$/.test(old) && old !== name) rmSync(join(this.#dir, old), { force: true });
    return file;
  }

  #file = (name: Program) => join(this.#dir, `${name}.aot`);
  #stamp = (name: Program) => join(this.#dir, `${name}.json`);

  async #compile(name: Program, file: string): Promise<Stamp> {
    const started = Date.now();
    const list = `${file}.files`;
    await this.#run([
      "compile",
      PROGRAMS[name],
      // Keeps the paths of the source files, which Cortana uses to find its packages and .env.
      "--compile-in-place",
      // Leaves Bun as the running program, so that Cortana can still start other programs with it.
      "--no-compile-runtime",
      // What `withBun` does for plain Bun. A compiled program ignores those options.
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      // An optional part of the voice package, which only looks for it.
      "--external=ffmpeg-static",
      `--metafile=${list}`,
      `--outfile=${file}`,
    ]);
    // Without arguments or input, each program loads everything and stops.
    await this.#run([RUN, file]);
    const { inputs } = JSON.parse(readFileSync(list, "utf8")) as { inputs: Record<string, unknown> };
    const files = [...Object.keys(inputs).map((path) => relative(this.#root, resolve(this.#root, path))), "package.json", "bun.lock", "tsconfig.json"].sort();
    const fingerprint = this.#fingerprint(files);
    // Otherwise old code could get the fingerprint of new code. Bun takes longer than 1 ms to start, so earlier changes are in.
    if (files.some((path) => statSync(join(this.#root, path)).ctimeMs > started + 1)) throw new Error("Cortana's files changed at the same time.");
    return { files, size: statSync(file).size, fingerprint };
  }

  async #run(args: string[]): Promise<void> {
    const running = run(this.#bun, args, { cwd: this.#root, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    running.child.stdin?.end();
    await running.catch((error: Error & { stderr?: string }) => {
      throw new Error(/^error: .+/m.exec(error.stderr ?? "")?.[0] ?? error.message.split("\n")[0]);
    });
  }

  /** Contents instead of dates, because copying a folder to a Mac can keep old dates. */
  #fingerprint(files: string[]): string {
    const { size, mtimeMs } = statSync(this.#bun);
    // The build runs only on this Mac, in this folder and with this Bun.
    const hash = createHash("sha256").update(JSON.stringify([this.#root, this.#bun, size, mtimeMs, process.arch, cpus()[0]?.model]));
    for (const path of files) {
      const content = readFileSync(join(this.#root, path));
      hash.update(`\n${path} ${content.length}\n`).update(content);
    }
    return hash.digest("hex");
  }
}

/** Whether a running program is a compiled one. */
export async function runsCompiled(pid: number): Promise<boolean> {
  const { stdout } = await run("ps", ["-ww", "-o", "command=", "-p", String(pid)]).catch(() => ({ stdout: "" }));
  return stdout.includes(` ${RUN} `);
}
