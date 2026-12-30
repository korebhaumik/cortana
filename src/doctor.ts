import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { agentEnv, type AgentId } from "./agents/commands.ts";
import { checkAgent, daysLeft } from "./agents/readiness.ts";
import { adapterVersions, updateCommand } from "./agents/updates.ts";
import { runsCompiled } from "./compiled.ts";
import { discordFrom, type Home } from "./config.ts";
import { checkDiscord } from "./hub/discord-check.ts";
import { hubUrl, tailscaleAddress } from "./network.ts";
import { runtimeProblem } from "./runtime.ts";
import { ROLES, type Services } from "./service.ts";
import { WorkerStore } from "./store/worker-store.ts";
import { git } from "./worker/git.ts";
import { readPower } from "./worker/power.ts";

const run = promisify(execFile);

export interface Finding {
  level: "ok" | "note" | "bad";
  text: string;
}
export const ICON = { ok: "✅", note: "⚠️ ", bad: "❌" };

const ok = (text: string): Finding => ({ level: "ok", text });
const note = (text: string): Finding => ({ level: "note", text });
const bad = (text: string): Finding => ({ level: "bad", text });
const message = (error: unknown) => (error instanceof Error ? error.message : "unknown error");

/** Looks over this Mac's setup. Changes nothing and uses none of your plans. */
export async function examine(home: Home, services: Services): Promise<[string, Finding[]][]> {
  let config, secrets, place;
  try {
    config = home.config();
    secrets = home.secrets();
    place = discordFrom(config.hub.discord);
  } catch (error) {
    return [["Settings", [bad(message(error))]]];
  }
  const { discordToken, workerKey } = secrets;
  const { hub, port } = { hub: config.worker.hub, port: config.hub.port };
  const [discord, connection, agents, adapter, projects, background, tools] = await Promise.all([
    discordToken && place ? checkDiscord(discordToken, place) : hub ? [] : [bad("Discord isn't set up. Run: cortana discord")],
    checkHubs([hub ?? "127.0.0.1", ...otherHubs(home.path("worker.db"))].map((place) => hubUrl(place, port)), workerKey, hub),
    checkAgents(),
    checkAdapter(),
    Promise.all(Object.entries(config.worker.projects).map(([name, project]) => checkProject(name, project))),
    checkBackground(services, !!discordToken),
    checkGitHub(),
  ]);
  return [
    ["This Mac", [checkBun(), ...background, tailscaleAddress() ? ok("Tailscale is on") : note("Tailscale is off, so other Macs can't connect"), connection]],
    ...(discord.length ? ([["Discord", discord]] as [string, Finding[]][]) : []),
    ["Agents", [...agents, adapter]],
    ["Projects", [...(projects.length ? projects.flat() : [note("There are none yet. Add one with: cortana project NAME FOLDER")]), tools]],
  ];
}

export function checkBun(version = process.versions.bun): Finding {
  const problem = runtimeProblem(version);
  return problem ? bad(problem) : ok(`Bun ${version}`);
}

/** Where else this Mac's worker was told to look, if it has run before. */
function otherHubs(database: string): string[] {
  if (!existsSync(database)) return [];
  const store = new WorkerStore(database);
  try {
    return store.hub().hubs;
  } finally {
    store.close();
  }
}

/** Only one of them is active, so one is enough. */
async function checkHubs(urls: string[], key: string, elsewhere?: string): Promise<Finding> {
  const findings = await Promise.all([...new Set(urls)].map(async (url) => ({ url, ...(await checkHub(url, key, elsewhere)) })));
  const good = findings.find(({ level }) => level === "ok");
  if (!good) return findings.find(({ level }) => level === "bad") ?? findings[0]!;
  return ok(good.url === urls[0] ? good.text : `Can reach the hub at ${new URL(good.url).hostname}`);
}

/** Knocks with this Mac's key, and leaves before it would count as a worker. */
export function checkHub(url: string, key: string, elsewhere?: string): Promise<Finding> {
  const where = elsewhere ? `the hub at ${elsewhere}` : "the hub on this Mac";
  return new Promise<Finding>((resolve) => {
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 5000 });
    socket.on("open", () => (socket.close(), resolve(ok(`Can reach ${where}`))));
    socket.on("error", (error) =>
      resolve(
        error.message.includes("401")
          ? bad(`Connected to ${where}, but it doesn't accept this Mac. Join again with a code from /hosts add`)
          : note(`Can't reach ${where}. Is it running?`),
      ),
    );
  });
}

async function checkAgents(): Promise<Finding[]> {
  const ids: AgentId[] = ["claude", "codex", "antigravity", "opencode"];
  const states = await Promise.all(ids.map((id) => checkAgent(id)));
  if (states.every(({ ready }) => !ready)) return [bad("No agent is ready, so this Mac can't run tasks"), ...states.map(({ id, detail }) => note(`${id}: ${detail}`))];
  return states.map(({ id, ready, detail, expires }) => {
    const until = expires ? `, until ${new Date(expires).toLocaleDateString("en-GB", { dateStyle: "long" })} unless it renews itself` : "";
    return ready && !(expires && daysLeft(expires) < 7) ? ok(`${id}: ${detail}${until}`) : note(`${id}: ${detail}`);
  });
}

export async function checkAdapter(versions = adapterVersions): Promise<Finding> {
  try {
    const { installed, latest, outdated } = await versions();
    if (!outdated) return ok(`Claude's adapter ${installed} is the newest`);
    return note(`Claude's adapter ${latest} is out, and this Mac has ${installed}. In Cortana's folder, run: ${updateCommand}`);
  } catch (error) {
    return note(`Can't check for a new version of Claude's adapter: ${message(error)}`);
  }
}

export async function checkProject(name: string, { path, base }: { path: string; base?: string | undefined }): Promise<Finding[]> {
  if (!existsSync(path)) return [bad(`${name}: ${path} doesn't exist`)];
  try {
    await git(path, "rev-parse", "--verify", "--quiet", `${base ?? "HEAD"}^{commit}`);
  } catch {
    return [bad(`${name}: ${base ? `there's no branch ${base}` : "it has no commits yet"}`)];
  }
  const remote = await git(path, "remote", "get-url", "origin").catch(() => "");
  return [ok(`${name}: ${/github\.com/.test(remote) ? "on GitHub, so finished work gets a draft pull request" : "not on GitHub, so there are no pull requests"}`), ...guarded(name, path)];
}

/** macOS keeps background programs out of these folders until you allow it. */
export function guarded(what: string, path: string, user = homedir()): Finding[] {
  const inside = ["Desktop", "Documents", "Downloads", join("Library", "Mobile Documents")].some((folder) => path.startsWith(join(user, folder) + sep));
  return inside ? [note(`${what} is in a folder that macOS guards. If tasks fail in the background, move it, for example to ~/dev`)] : [];
}

export async function checkBackground(services: Pick<Services, "state" | "log">, hasHub: boolean): Promise<Finding[]> {
  const findings = guarded("Cortana itself", fileURLToPath(import.meta.url));
  const missing: string[] = [];
  for (const role of ROLES) {
    const { installed, loaded, pid, lastExit } = await services.state(role);
    if (loaded && pid) {
      findings.push(
        (await runsCompiled(pid))
          ? ok(`The ${role} runs in the background, compiled for this Mac`)
          : note(`The ${role} runs in the background with plain Bun, which starts slower and uses more memory. To compile it, run: cortana restart`),
      );
    } else if (loaded || installed) {
      findings.push(bad(`The ${role} is installed but not running${lastExit ? ` (last exit: ${lastExit})` : ""}. See ${services.log(role)}, then run: cortana install`));
    } else if (role === "worker" || hasHub) missing.push(role);
  }
  if (missing.length) findings.push(note(`The ${missing.join(" and the ")} won't start at login. To change that, run: cortana install`));
  if (hasHub && !(await readPower()).portable) {
    const { stdout = "" } = await run("pmset", ["-g"]).catch(() => ({ stdout: "" }));
    if (/^\s*autorestart\s+0/m.test(stdout)) findings.push(note("This Mac stays off after a power cut. You can change that in System Settings > Energy"));
  }
  return findings;
}

async function checkGitHub(): Promise<Finding> {
  try {
    await run("gh", ["auth", "status"], { env: agentEnv(), timeout: 15_000 });
    return ok("gh is signed in to GitHub");
  } catch (error) {
    return note((error as { code?: unknown }).code === "ENOENT" ? "gh isn't installed, so there are no draft pull requests" : "gh isn't signed in to GitHub, so there are no draft pull requests. Run: gh auth login");
  }
}
