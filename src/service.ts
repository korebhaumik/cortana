import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Home } from "./config.ts";
import { withBun } from "./runtime.ts";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const MAX_LOG = 5 * 1024 * 1024;

export type Role = "hub" | "worker";
export const ROLES: Role[] = ["hub", "worker"];

export interface ServiceState {
  installed: boolean;
  loaded: boolean;
  pid?: number;
  lastExit?: string;
}

/** Runs Cortana in the background with launchd: from login on, and again after a crash. */
export class Services {
  readonly #home: Home;
  readonly #folder: string;
  readonly #domain = `gui/${userInfo().uid}`;

  constructor(home: Home, folder = join(homedir(), "Library", "LaunchAgents")) {
    this.#home = home;
    this.#folder = folder;
  }

  label(role: Role): string {
    // Settings in another folder are another Cortana.
    const usual = this.#home.dir === join(homedir(), ".cortana");
    return `com.cortana.${role}${usual ? "" : `.${createHash("sha256").update(this.#home.dir).digest("hex").slice(0, 8)}`}`;
  }

  file = (role: Role) => join(this.#folder, `${this.label(role)}.plist`);
  log = (role: Role) => this.#home.path("logs", `${role}.log`);

  async install(role: Role): Promise<void> {
    await this.#unload(role);
    mkdirSync(this.#home.path("logs"), { recursive: true, mode: 0o700 });
    mkdirSync(this.#folder, { recursive: true });
    const { CORTANA_HOME } = process.env;
    const bun = withBun(CLI, role);
    writeFileSync(
      this.file(role),
      plist({
        label: this.label(role),
        command: [bun.command, ...bun.args],
        env: { PATH: searchPath(process.env.PATH ?? ""), ...(CORTANA_HOME ? { CORTANA_HOME } : {}) },
        log: this.log(role),
        // Discord resets the token of a bot that signs in 1,000 times in a day, so a hub that keeps crashing must wait.
        // One that ran for longer than this starts again at once.
        throttle: role === "hub" ? 100 : 10,
      }),
      { mode: 0o644 },
    );
    await run("launchctl", ["bootstrap", this.#domain, this.file(role)]);
  }

  /** False if it wasn't installed. */
  async uninstall(role: Role): Promise<boolean> {
    const { installed, loaded } = await this.state(role);
    await this.#unload(role);
    rmSync(this.file(role), { force: true });
    return installed || loaded;
  }

  /** Needed after an update or a change of settings. `cli.ts` then picks the compiled program, if it is up to date. */
  async restart(role: Role): Promise<void> {
    await run("launchctl", ["kickstart", "-k", `${this.#domain}/${this.label(role)}`], { timeout: 60_000 });
  }

  async state(role: Role): Promise<ServiceState> {
    const installed = existsSync(this.file(role));
    try {
      const { stdout } = await run("launchctl", ["print", `${this.#domain}/${this.label(role)}`]);
      const pid = /^\tpid = (\d+)$/m.exec(stdout)?.[1];
      const lastExit = /^\tlast exit code = (.+)$/m.exec(stdout)?.[1];
      return { installed, loaded: true, ...(pid ? { pid: Number(pid) } : {}), ...(lastExit ? { lastExit } : {}) };
    } catch {
      return { installed, loaded: false };
    }
  }

  /** Waits until it is really gone, because launchd refuses to load it again before that. */
  async #unload(role: Role): Promise<void> {
    if (!(await this.state(role)).loaded) return;
    await run("launchctl", ["bootout", `${this.#domain}/${this.label(role)}`], { timeout: 60_000 }).catch(() => {});
    for (let n = 0; n < 160 && (await this.state(role)).loaded; n++) await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Keeps one earlier part of a log that has grown too large. launchd appends, so the file has to stay. */
export function trimLog(file: string, max = MAX_LOG): void {
  if (!existsSync(file) || statSync(file).size <= max) return;
  copyFileSync(file, `${file}.old`);
  truncateSync(file);
}

/** launchd starts programs without your shell's settings, so they are told where the agents are. */
export function searchPath(path: string): string {
  const usual = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  // Without Node, `bun run` adds a temporary folder where `node` is really Bun.
  const added = /node_modules|\/bun-node-/;
  const own = path.split(":").filter((dir) => dir.startsWith("/") && !added.test(dir));
  return [...new Set([...own, ...usual])].join(":");
}

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function plist({ label, command, env, log, throttle }: { label: string; command: string[]; env: Record<string, string>; log: string; throttle: number }): string {
  const text = (value: string) => `<string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(label)}
  <key>ProgramArguments</key><array>${command.map(text).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([name, value]) => `<key>${xml(name)}</key>${text(value)}`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${throttle}</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key>${text(log)}
  <key>StandardErrorPath</key>${text(log)}
</dict>
</plist>
`;
}
