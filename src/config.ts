import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";
import { hostName, PERSONAL } from "./protocol.ts";
import { homeDir } from "./runtime.ts";

const discordId = z.string().regex(/^\d{17,20}$/, "must be a Discord ID (17 to 20 digits)");

const places = z.object({
  guildId: discordId, channelId: discordId, ownerId: discordId,
  alertsChannelId: discordId.optional(), inboxChannelId: discordId.optional(),
  insightsChannelId: discordId.optional(), goalsChannelId: discordId.optional(),
  generalChannelId: discordId.optional(),
});
const discordPlace = places.refine((place) => !place.generalChannelId || !privateChannels(place).includes(place.generalChannelId),
  "The shared general channel must be separate from Cortana's private channels.");

export function privateChannels(place: DiscordPlace): string[] {
  return [place.channelId, place.alertsChannelId, place.inboxChannelId, place.insightsChannelId, place.goalsChannelId].filter((id): id is string => !!id);
}
export type DiscordPlace = z.infer<typeof places>;

const ENV_FILE = fileURLToPath(new URL("../.env", import.meta.url));

/**
 * The Discord IDs, with any in the project's .env file taking priority over saved ones.
 * Undefined if none are set anywhere. The bot token is never read from .env.
 */
export function discordFrom(saved: Partial<DiscordPlace> | undefined, envFile = ENV_FILE): DiscordPlace | undefined {
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const alertsChannelId = env.ALERTS_CHANNEL_ID || saved?.alertsChannelId;
  const inboxChannelId = env.INBOX_CHANNEL_ID || saved?.inboxChannelId;
  const insightsChannelId = env.INSIGHTS_CHANNEL_ID || saved?.insightsChannelId;
  const goalsChannelId = env.GOALS_CHANNEL_ID || saved?.goalsChannelId;
  const generalChannelId = env.GENERAL_CHANNEL_ID || saved?.generalChannelId;
  const place = {
    guildId: env.SERVER_ID || saved?.guildId,
    channelId: env.CHANNEL_ID || saved?.channelId,
    ownerId: env.USER_ID || saved?.ownerId,
    ...(alertsChannelId ? { alertsChannelId } : {}),
    ...(inboxChannelId ? { inboxChannelId } : {}),
    ...(insightsChannelId ? { insightsChannelId } : {}),
    ...(goalsChannelId ? { goalsChannelId } : {}),
    ...(generalChannelId ? { generalChannelId } : {}),
  };
  if (!place.guildId && !place.channelId && !place.ownerId) return undefined;
  const result = discordPlace.safeParse(place);
  if (!result.success) throw new Error(`The Discord IDs are not valid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export const configSchema = z.object({
  hub: z
    .object({
      port: z.number().int().default(4680),
      discord: discordPlace.optional(),
    })
    .prefault({}),
  worker: z.object({
    name: hostName,
    /** The hub's address, once this Mac has joined one. Without it, the hub is on this Mac. */
    hub: z.string().optional(),
    maxTasks: z.number().int().positive().default(1),
    /** Take new work while on battery, without being named. */
    workOnBattery: z.boolean().default(false),
    taskMinutes: z.number().positive().default(60),
    /** You are told when an agent shows no sign of life for this long. */
    quietMinutes: z.number().positive().default(10),
    opencodeModel: z.string().default("opencode/deepseek-v4.1-flash-free"),
    projects: z.record(
      z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).refine((name) => name !== PERSONAL, `"${PERSONAL}" is the name of Cortana's own space, so give this project another one`),
      z.object({
        path: z.string(),
        base: z.string().optional(),
        /** Push finished work and open a draft pull request, if the project is on GitHub. */
        pullRequests: z.boolean().default(true),
        /** Ask for pictures of changes that you can see in the app. */
        screenshots: z.boolean().default(true),
        /** Send the agent back when its pull request has failed checks, conflicts or new comments. */
        follow: z.boolean().optional(),
        /** GitHub names whose comments count for that, besides your own. */
        reviewers: z.array(z.string()).optional(),
        /** Runs in each new worktree before the agent starts, such as "bun install". */
        setup: z.string().trim().min(1).optional(),
      }),
    ),
  }),
});
export type Config = z.infer<typeof configSchema>;
export type WorkerConfig = Omit<Config["worker"], "projects"> & { projects: z.input<typeof configSchema>["worker"]["projects"] };

const secretsSchema = z.object({ workerKey: z.string().min(32), discordToken: z.string().optional() });
export type Secrets = z.infer<typeof secretsSchema>;

/** Everything Cortana keeps for one host. Set CORTANA_HOME to use another folder. */
export class Home {
  readonly dir: string;
  constructor(dir = homeDir()) {
    this.dir = dir;
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  /** Creates what is missing and leaves existing settings alone. */
  init(maxTasks = 1): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.path("config.json"))) {
      this.saveConfig(configSchema.parse({ worker: { name: hostname().split(".")[0], maxTasks, projects: {} } }));
    }
    if (!existsSync(this.path("secrets.json"))) {
      this.saveSecrets({ workerKey: randomBytes(32).toString("hex") });
    }
  }

  config = (): Config => this.#read("config.json", configSchema);
  secrets = (): Secrets => this.#read("secrets.json", secretsSchema);
  saveConfig = (config: Config) => this.#write("config.json", config);
  saveSecrets = (secrets: Secrets) => this.#write("secrets.json", secrets);

  #read<T>(name: string, schema: z.ZodType<T>): T {
    const file = this.path(name);
    if (!existsSync(file)) throw new Error(`${file} is missing. Run "cortana init" first.`);
    const result = schema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!result.success) throw new Error(`${file} is not valid:\n${z.prettifyError(result.error)}`);
    return result.data;
  }

  #write(name: string, value: unknown): void {
    const temporary = this.path(`${name}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.path(name));
  }
}
