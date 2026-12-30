#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { checkAgent } from "./agents/readiness.ts";
import { configSchema, discordFrom, Home } from "./config.ts";
import { DiscordChat } from "./hub/discord.ts";
import { Hub } from "./hub/hub.ts";
import { hubUrl, tailscaleAddress } from "./network.ts";
import { join } from "./worker/join.ts";
import { readPower } from "./worker/power.ts";
import { Worker } from "./worker/worker.ts";
import { git } from "./worker/git.ts";

const USAGE = `cortana init                                     create the settings folder
cortana discord [--server ID] [--channel ID] [--owner ID]
                                                 connect your bot; asks for its token.
                                                 IDs in .env are used if you leave them out
cortana project NAME FOLDER [--base BRANCH]      let tasks use a git repository
cortana hub                                      run the Discord side
cortana worker                                   run tasks on this Mac
cortana worker join HUB CODE                     let a hub on another Mac use this one`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: "string" },
    channel: { type: "string" },
    owner: { type: "string" },
    base: { type: "string" },
  },
});
const home = new Home();
const log = (line: string) => console.log(`${new Date().toLocaleTimeString()} ${line}`);

async function main([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case "init":
      await initialise();
      return console.log(`Settings are in ${home.dir}`);
    case "discord": {
      const { server, channel, owner } = values;
      const config = home.config();
      const known = discordFrom(config.hub.discord);
      const next = configSchema.parse({
        ...config,
        hub: {
          ...config.hub,
          discord: { guildId: server ?? known?.guildId, channelId: channel ?? known?.channelId, ownerId: owner ?? known?.ownerId },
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
      if (!name || !folder) throw new Error(USAGE);
      const path = await git(resolve(folder), "rev-parse", "--show-toplevel").catch(() => {
        throw new Error(`${resolve(folder)} is not a git repository.`);
      });
      const config = home.config();
      const { pullRequests = true } = config.worker.projects[name] ?? {};
      config.worker.projects[name] = { path, pullRequests, ...(values.base ? { base: values.base } : {}) };
      home.saveConfig(configSchema.parse(config));
      return console.log(`Added ${name}: ${path}. Restart the worker to use it.`);
    }
    case "hub": {
      const { hub, worker } = home.config();
      const { discordToken, workerKey } = home.secrets();
      const discord = discordFrom(hub.discord);
      if (!discord || !discordToken) throw new Error('Discord is not set up. Run "cortana discord" first.');
      const running = await Hub.start({
        chat: new DiscordChat(discordToken, discord, log),
        owner: discord,
        port: hub.port,
        local: { name: worker.name, key: workerKey },
        address: tailscaleAddress,
        secrets: [discordToken, workerKey],
        database: home.path("hub.db"),
        memory: home.path("memory.md"),
        brain: { dir: home.path("brain"), socket: home.path("cortana.sock") },
        log,
      });
      log(`hub ready on port ${running.port}`);
      return closeOnSignal(() => running.close());
    }
    case "worker": {
      if (args[0] === "join") return joinHub(args[1], args[2]);
      const { hub, worker } = home.config();
      for (const [name, { path }] of Object.entries(worker.projects)) {
        if (!existsSync(path)) throw new Error(`Project ${name} points to ${path}, which doesn't exist.`);
      }
      const running = new Worker({
        config: worker,
        hubUrl: hubUrl(worker.hub ?? "127.0.0.1", hub.port),
        key: home.secrets().workerKey,
        database: home.path("worker.db"),
        worktrees: home.path("worktrees"),
        attachments: home.path("attachments"),
        log,
      });
      log(`worker ${worker.name} started`);
      return closeOnSignal(() => running.close());
    }
    default:
      console.log(USAGE);
      if (command) process.exitCode = 1;
  }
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
