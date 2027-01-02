import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { checkAgent } from "./agents/readiness.ts";
import { adapterVersions } from "./agents/updates.ts";
import { examine, ICON } from "./doctor.ts";
import { Awake } from "./awake.ts";
import { Build } from "./compiled.ts";
import { configSchema, discordFrom, Home } from "./config.ts";
import { DiscordChat } from "./hub/discord.ts";
import { DiscordBoard } from "./hub/discord-board.ts";
import { Hub } from "./hub/hub.ts";
import { Keeper } from "./hub/keeper.ts";
import { transcriber } from "./hub/voice.ts";
import { isLocked, lock } from "./lock.ts";
import { ROLES, Services, trimLog, type Role } from "./service.ts";
import { hubUrl, tailscaleAddress } from "./network.ts";
import { PERSONAL } from "./protocol.ts";
import { join } from "./worker/join.ts";
import { readPower } from "./worker/power.ts";
import { Worker } from "./worker/worker.ts";
import { git } from "./worker/git.ts";

const USAGE = `cortana init                                     create the settings folder
cortana discord [--server ID] [--channel ID] [--owner ID] [--alerts ID] [--inbox ID] [--insights ID] [--goals ID] [--general ID]
                                                 connect your bot; asks for its token.
                                                 IDs in .env are used if you leave them out
cortana project NAME FOLDER [--base BRANCH] [--setup COMMAND]
                                                 let tasks use a git repository. The command
                                                 prepares each new copy, such as "bun install"
cortana project NAME --remove                    stop using it for tasks; its files stay
cortana hub                                      run the Discord side
cortana worker                                   run tasks on this Mac
cortana worker join HUB CODE                     let a hub on another Mac use this one
cortana doctor                                   check this Mac's setup
cortana install [hub] [worker]                   run in the background from login on
cortana restart                                  restart what is installed, after a change
cortana uninstall [hub] [worker]                 stop running in the background`;

const NOTICED = "A running worker notices within a few seconds.";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: "string" },
    channel: { type: "string" },
    owner: { type: "string" },
    alerts: { type: "string" },
    inbox: { type: "string" },
    insights: { type: "string" },
    goals: { type: "string" },
    general: { type: "string" },
    base: { type: "string" },
    setup: { type: "string" },
    remove: { type: "boolean" },
  },
});
const home = new Home();
const services = new Services(home);
const build = new Build({ dir: home.path("build") });
const log = (line: string) => {
  const now = new Date();
  // A log file covers many days.
  console.log(`${process.stdout.isTTY ? now.toLocaleTimeString() : now.toLocaleString("sv")} ${line}`);
};

async function main([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case "init":
      await initialise();
      return console.log(`Settings are in ${home.dir}`);
    case "discord": {
      const { server, channel, owner, alerts, inbox, insights, goals, general } = values;
      const config = home.config();
      const known = discordFrom(config.hub.discord);
      const next = configSchema.parse({
        ...config,
        hub: {
          ...config.hub,
          discord: {
            guildId: server ?? known?.guildId, channelId: channel ?? known?.channelId, ownerId: owner ?? known?.ownerId,
            alertsChannelId: alerts ?? known?.alertsChannelId, generalChannelId: general ?? known?.generalChannelId,
            inboxChannelId: inbox ?? known?.inboxChannelId, insightsChannelId: insights ?? known?.insightsChannelId, goalsChannelId: goals ?? known?.goalsChannelId,
          },
        },
      });
      const discordToken = await askHidden("Paste the bot token, then press Return (it stays hidden): ");
      if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(discordToken)) {
        throw new Error("That isn't a bot token, so nothing was changed. It has three parts joined by dots.");
      }
      home.saveSecrets({ ...home.secrets(), discordToken });
      home.saveConfig(next);
      return console.log("Saved. Start it with: cortana hub");
    }
    case "project": {
      const [name, folder] = args;
      if (values.remove) {
        if (!name || folder) throw new Error(USAGE);
        const config = home.config();
        if (!Object.hasOwn(config.worker.projects, name)) throw new Error(`There is no project called "${name}".`);
        delete config.worker.projects[name];
        home.saveConfig(config);
        return console.log(`Removed ${name}. Its folder and branches are untouched. ${NOTICED}`);
      }
      if (!name || !folder) throw new Error(USAGE);
      if (name === PERSONAL) throw new Error(`"${PERSONAL}" is the name of Cortana's own space for work outside projects. Choose another name.`);
      const path = await git(resolve(folder), "rev-parse", "--show-toplevel").catch(() => {
        throw new Error(`${resolve(folder)} is not a git repository.`);
      });
      const config = home.config();
      const { pullRequests = true, screenshots = true, base: knownBase, setup: known, follow, reviewers } = config.worker.projects[name] ?? {};
      // An empty one removes it.
      const base = values.base ?? knownBase;
      const setup = values.setup ?? known;
      config.worker.projects[name] = { path, pullRequests, screenshots, ...(base?.trim() ? { base } : {}), ...(setup?.trim() ? { setup } : {}), ...(follow === undefined ? {} : { follow }), ...(reviewers ? { reviewers } : {}) };
      home.saveConfig(configSchema.parse(config));
      return console.log(`Added ${name}: ${path}. ${NOTICED}`);
    }
    case "hub": {
      const { hub, worker } = home.config();
      const { discordToken, workerKey } = home.secrets();
      const discord = discordFrom(hub.discord);
      if (!discord || !discordToken) throw new Error('Discord is not set up. Run "cortana discord" first.');
      const unlock = await only("hub");
      const [database, memory] = [home.path("hub.db"), home.path("memory.md")];
      const running = await Keeper.start({
        board: new DiscordBoard(discordToken, discord),
        host: worker.name,
        key: workerKey,
        port: hub.port,
        address: tailscaleAddress,
        joined: worker.hub,
        database,
        memory,
        startHub: async (controls) => {
          const started = await Hub.start({
            chat: new DiscordChat(discordToken, discord, log),
            owner: discord,
            port: hub.port,
            local: { name: worker.name, key: workerKey },
            adapter: () => adapterVersions(),
            transcribe: transcriber(() => build.transcriber()),
            address: tailscaleAddress,
            secrets: [discordToken, workerKey],
            database,
            memory,
            brain: { dir: home.path("brain"), socket: home.path("cortana.sock"), toolServer: () => build.start("tool-server"), agents: build.agents() },
            log,
            ...controls,
          });
          log(`hub ready on port ${started.port}`);
          return started;
        },
        log,
      });
      if (!running.active) log("another Mac may run the hub, so this one looks first");
      // A desktop that runs the hub is meant to be there for you.
      if (!(await readPower()).portable) new Awake().hold("plugged in");
      return closeOnSignal(() => running.close().finally(unlock));
    }
    case "worker": {
      if (args[0] === "join") return joinHub(args[1], args[2]);
      const { hub, worker } = home.config();
      for (const [name, { path }] of Object.entries(worker.projects)) {
        if (!existsSync(path)) throw new Error(`Project ${name} points to ${path}, which doesn't exist.`);
      }
      const unlock = await only("worker");
      const running = new Worker({
        config: worker,
        projects: () => home.config().worker.projects,
        hubUrl: hubUrl(worker.hub ?? "127.0.0.1", hub.port),
        key: home.secrets().workerKey,
        database: home.path("worker.db"),
        worktrees: home.path("worktrees"),
        personal: home.path("personal"),
        attachments: home.path("attachments"),
        awake: new Awake(),
        agents: build.agents(),
        log,
      });
      log(`worker ${worker.name} started`);
      return closeOnSignal(() => running.close().finally(unlock));
    }
    case "doctor": {
      const sections = await examine(home, services);
      for (const [title, findings] of sections) {
        console.log(`\n${title}`);
        for (const { level, text } of findings) console.log(`  ${ICON[level]} ${text}`);
      }
      const wrong = sections.flatMap(([, findings]) => findings).filter(({ level }) => level === "bad").length;
      console.log(wrong ? `\n${wrong} to fix.` : "\nNothing is wrong.");
      if (wrong) process.exitCode = 1;
      return;
    }
    case "install":
      return install(rolesFrom(args));
    case "restart": {
      const states = await Promise.all(ROLES.map(async (role) => ({ role, ...(await services.state(role)) })));
      const loaded = states.filter((state) => state.loaded);
      if (!loaded.length) throw new Error("Nothing runs in the background. Start it with: cortana install");
      await compile();
      for (const { role } of loaded) {
        await services.restart(role);
        console.log(`Restarted the ${role}.`);
      }
      return;
    }
    case "uninstall":
      for (const role of rolesFrom(args) ?? ROLES) {
        console.log((await services.uninstall(role)) ? `The ${role} is stopped and no longer starts at login.` : `The ${role} wasn't installed.`);
      }
      if ((await Promise.all(ROLES.map((role) => services.state(role)))).every(({ installed, loaded }) => !installed && !loaded)) build.remove();
      return;
    default:
      console.log(USAGE);
      if (command) process.exitCode = 1;
  }
}

function rolesFrom(args: string[]): Role[] | undefined {
  if (!args.every((arg): arg is Role => ROLES.some((role) => role === arg))) throw new Error(USAGE);
  return args.length ? args : undefined;
}

async function install(asked?: Role[]): Promise<void> {
  const { hub } = home.config();
  const connected = !!home.secrets().discordToken && !!discordFrom(hub.discord);
  if (asked?.includes("hub") && !connected) throw new Error('Discord is not set up. Run "cortana discord" first.');
  const roles = asked ?? (connected ? ROLES : (["worker"] as const));
  // One in a terminal would fight with one in the background.
  for (const role of roles) {
    if (!(await services.state(role)).loaded && (await isLocked(home.path(`${role}.lock`)))) {
      throw new Error(`The ${role} is running in a terminal. Stop it there with Ctrl+C, then run this again.`);
    }
  }
  await compile();
  for (const role of roles) {
    await services.install(role);
    console.log(`The ${role} now runs in the background and starts at login. Its log: ${services.log(role)}`);
  }
}

/** Cortana does the same without it, so a failure stops nothing. */
async function compile(): Promise<void> {
  console.log("Compiling Cortana for this Mac...");
  await build.make().catch((error: Error) => {
    console.log(`That didn't work, so Cortana runs with plain Bun. It does the same, but starts slower and uses more memory.\nThe reason: ${error.message}`);
  });
}

/** Refuses to run twice. Two workers with one key would keep cutting each other off. */
async function only(role: Role): Promise<() => Promise<void>> {
  trimLog(services.log(role));
  setInterval(() => trimLog(services.log(role)), 24 * 3_600_000).unref();
  return lock(home.path(`${role}.lock`)).catch(async (error: Error) => {
    if (!(await isLocked(home.path(`${role}.lock`)))) throw error;
    const { loaded } = await services.state(role);
    throw new Error(`The ${role} is already running${loaded ? ' in the background. To run it here instead, first run "cortana uninstall"' : " in another terminal"}.`);
  });
}

/** A laptop runs one task at a time, and a desktop two. */
async function initialise(): Promise<void> {
  home.init((await readPower()).portable ? 1 : 2);
}

async function joinHub(hub?: string, code?: string): Promise<void> {
  if (!hub || !code) throw new Error(USAGE);
  await initialise();
  const config = home.config();
  const { name, projects } = config.worker;
  const address = hubUrl(hub, config.hub.port);
  console.log("Checking this Mac's agents...");
  const agents = await Promise.all((["claude", "codex", "antigravity", "opencode"] as const).map((id) => checkAgent(id)));
  const { workerKey: key } = home.secrets();
  console.log("Confirm this Mac in Discord.");
  const accepted = await join({ hubUrl: address, code, key, name, projects: Object.keys(projects), agents });
  home.saveConfig({ ...config, worker: { ...config.worker, hub } });
  console.log(`Joined as ${accepted}. Start it with: cortana worker`);
}

function closeOnSignal(close: () => Promise<void>): void {
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      log("stopping");
      close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
}

/** Some terminals mark pasted text with invisible codes. */
const clean = (typed: string) => typed.replace(/\u001b\[20[01]~/g, "").trim();

async function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error("Run this in a terminal, so the token can be typed without being shown.");
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  try {
    let typed = "";
    for await (const chunk of stdin) {
      for (const key of String(chunk)) {
        if (key === "\r" || key === "\n") return clean(typed);
        if (key === "\u0003") throw new Error("Cancelled.");
        if (key === "\u007f" || key === "\b") typed = typed.slice(0, -1);
        else if (key === "\u0015") typed = ""; // Ctrl+U clears the line, as in a shell.
        else if (key >= " " || key === "\u001b") typed += key; // Other control keys do nothing.
      }
      const { length } = clean(typed);
      stdout.write(`\r\u001b[K${question}${length ? `${length} characters received` : ""}`);
    }
    return clean(typed);
  } finally {
    stdin.setRawMode(false);
    stdout.write("\n");
  }
}

main(positionals).catch((error: unknown) => {
  if (error instanceof z.ZodError) console.error(z.prettifyError(error));
  else console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
