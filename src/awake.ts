import { spawn, type ChildProcess } from "node:child_process";

/** "always" also holds on battery. "plugged in" lets a laptop on battery sleep. */
export type Hold = "always" | "plugged in";

/** Keeps this Mac from going to sleep by itself. Closing a laptop's lid still puts it to sleep. */
export class Awake {
  readonly #command: string;
  #child: ChildProcess | undefined;
  #held: Hold | undefined;

  constructor(command = "/usr/bin/caffeinate") {
    this.#command = command;
  }

  hold(wanted: Hold | undefined): void {
    if (wanted === this.#held) return;
    this.#held = wanted;
    this.#child?.kill();
    this.#child = undefined;
    if (!wanted) return;
    // It ends by itself if this process does.
    const child = spawn(this.#command, [wanted === "always" ? "-i" : "-s", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", () => {}); // Not a Mac. Nothing depends on this.
    child.unref();
    this.#child = child;
  }
}
