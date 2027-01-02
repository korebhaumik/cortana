import { z } from "zod";
import { MODEL_NAMES } from "./agents/profiles.ts";

export const PROTOCOL = 17;

/** The reasoning levels you can choose. Not every model offers each of them. */
export const REASONING = ["low", "medium", "high"] as const;
export type Reasoning = (typeof REASONING)[number];

/** Whether an agent may change files, or only plans until you give the go-ahead. */
export const TASK_MODES = ["plan", "agent"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

/** The ways GitHub can merge a pull request. */
export const MERGE_METHODS = ["SQUASH", "MERGE", "REBASE"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** Every Mac has this space for work that belongs to no project. It is a plain folder, so there are no branches. */
export const PERSONAL = "personal";

const finalStates = ["done", "failed", "stopped", "interrupted"] as const;
export type FinalState = (typeof finalStates)[number];
/** A waiting task goes on by itself once its agent's plan has a new limit. */
const activeStates = ["queued", "running", "waiting"] as const;
export type TaskState = (typeof activeStates)[number] | FinalState;
export const isActive = (state: TaskState): boolean => activeStates.some((active) => active === state);

export const taskEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued"), ahead: z.number() }),
  /** A review has no branch of its own. */
  z.object({ kind: z.literal("running"), branch: z.string().optional(), planning: z.boolean().default(false) }),
  /** What the agent reports it is using, which can differ from what was asked for. */
  z.object({ kind: z.literal("settings"), model: z.string(), reasoning: z.string() }),
  z.object({ kind: z.literal("activity"), text: z.string() }),
  /** A quiet one is only about progress, so it doesn't notify you. */
  z.object({
    kind: z.literal("notice"),
    text: z.string(),
    quiet: z.boolean().optional(),
    /** Whether the agent seems stuck, which comes with a button to stop it, or works again after that. */
    stuck: z.boolean().optional(),
  }),
  /** The agent's plan is used up. The task goes on at that time, in milliseconds. */
  z.object({ kind: z.literal("waiting"), agent: z.string(), until: z.number() }),
  /** The agent waits for an answer. */
  z.object({
    kind: z.literal("question"),
    id: z.string(),
    text: z.string(),
    options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
    several: z.boolean(),
  }),
  /** The question is closed. The text says how. */
  z.object({ kind: z.literal("answered"), id: z.string(), text: z.string() }),
  z.object({
    kind: z.literal("finished"),
    state: z.enum(finalStates),
    text: z.string(),
    branch: z.string().optional(),
    commits: z.number().default(0),
    files: z.array(z.string()).default([]),
    uncommitted: z.number().default(0),
    /** Everything the branch changes. Missing if that is nothing, or too much to send. */
    diff: z.string().optional(),
    /** Files that the text links to or shows, in base64. */
    attached: z.array(z.object({ name: z.string(), data: z.string() })).max(8).default([]),
    /** It failed because the agent's plan is used up, and can be tried again. */
    limited: z.boolean().default(false),
    /** The text is a plan, and nothing was changed yet. */
    planned: z.boolean().default(false),
    /** Its draft pull request, or why there is none. */
    pr: z.object({ url: z.string().startsWith("https://github.com/").optional(), note: z.string().optional() }).optional(),
  }),
]);
export type TaskEvent = z.infer<typeof taskEvent>;

/** Something you attached in Discord. The host that needs it downloads it, and only from Discord. */
const fileLink = z.object({
  name: z.string(),
  url: z.string().refine((url) => /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(url), "must be a Discord attachment"),
});
export type FileLink = z.infer<typeof fileLink>;
const files = z.array(fileLink).max(10).default([]);

export const taskStart = z.object({
  type: z.literal("start"),
  taskId: z.string().regex(/^[0-9a-f]{6}$/),
  project: z.string(),
  prompt: z.string(),
  branch: z.string().regex(/^[a-z]+\/[a-z0-9-]+$/),
  model: z.enum(MODEL_NAMES),
  reasoning: z.string(),
  /** Look but don't touch. Without a task or branch, it looks at the project as it is. */
  review: z.object({ task: z.string().optional(), branch: z.string().optional() }).optional(),
  /** Makes a plan, and changes nothing until you give the go-ahead. */
  plan: z.boolean().default(false),
  /** Starts on the branch of this earlier task, which is on the same Mac. */
  on: z.string().optional(),
  files,
});
export type TaskStart = z.input<typeof taskStart>;

/** Without an option or text, you chose not to answer. */
const answer = z.object({
  type: z.literal("answer"),
  taskId: z.string(),
  questionId: z.string(),
  option: z.number().int().optional(),
  text: z.string().optional(),
});
export type AnswerMessage = z.infer<typeof answer>;

/** Where the hub may be found, besides the address a worker already has. */
const hubs = z.array(z.string()).max(10);

/** What can be removed: worktrees and attachments by the ID of their task, and files in the personal space by name. */
const leftovers = z.object({ trees: z.array(z.string()), files: z.array(z.string()), general: z.array(z.string()) });
export type Picked = z.infer<typeof leftovers>;
export type Leftover = keyof Picked;

const pullChange = z.discriminatedUnion("does", [
  z.object({ does: z.literal("ready") }),
  /** The commit is the one you saw, so that nothing newer is merged. */
  z.object({ does: z.literal("merge"), head: z.string().regex(/^[0-9a-f]{40}$/), method: z.enum(MERGE_METHODS) }),
]);
export type PullChange = z.infer<typeof pullChange>;

export const toWorker = z.discriminatedUnion("type", [
  /** The term says how recent this hub is. A worker ignores an older one than it has seen. */
  z.object({ type: z.literal("welcome"), term: z.number(), hubs }),
  z.object({ type: z.literal("hubs"), hubs }),
  taskStart,
  /** An urgent one doesn't wait: it interrupts an agent that can't take messages while it works, or goes to the front of the queue. */
  z.object({ type: z.literal("message"), taskId: z.string(), text: z.string(), files, urgent: z.boolean().default(false) }),
  z.object({ type: z.literal("stop"), taskId: z.string() }),
  /** Your go-ahead for a plan, with anything you added to it. */
  z.object({ type: z.literal("build"), taskId: z.string(), text: z.string().default("") }),
  answer,
  /** Goes on with a task that its plan's limit stopped, without waiting for the reset. */
  z.object({ type: z.literal("retry"), taskId: z.string() }),
  /** The same, but another model takes over the work. */
  z.object({ type: z.literal("handover"), taskId: z.string(), model: z.enum(MODEL_NAMES) }),
  /** How hard the agent thinks from its next run on. The conversation stays the same. */
  z.object({ type: z.literal("reasoning"), taskId: z.string(), level: z.enum(REASONING) }),
  /** Whether it plans or builds from its next run on. Like the go-ahead for a plan, only you can cause this. */
  z.object({ type: z.literal("mode"), taskId: z.string(), mode: z.enum(TASK_MODES) }),
  z.object({ type: z.literal("ack"), taskId: z.string(), seq: z.number() }),
  /** Asks how much of each agent's plan is used. */
  z.object({ type: z.literal("usage"), id: z.string() }),
  /** Asks what finished tasks left behind. */
  z.object({ type: z.literal("survey"), id: z.string() }),
  /** Removes these things that the survey found, except for what has changed since. */
  z.object({ type: z.literal("clean"), id: z.string(), survey: z.string(), picked: leftovers }),
  /** Deletes the agents' sessions and the worktrees of tasks whose thread you deleted. */
  z.object({ type: z.literal("discard"), id: z.string(), tasks: z.array(z.string()) }),
  /** Asks what became of pull requests that this host opened. */
  z.object({ type: z.literal("pulls"), id: z.string(), urls: z.array(z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/)) }),
  /** Asks for the latest release of a project on GitHub. */
  z.object({ type: z.literal("release"), id: z.string(), project: z.string() }),
  /** Looks at a task's pull request, or changes it. Only a button that you pressed can cause a change. */
  z.object({ type: z.literal("pull"), id: z.string(), taskId: z.string(), change: pullChange.optional() }),
]);
export type ToWorker = z.input<typeof toWorker>;

export const hello = z.object({
  type: z.literal("hello"),
  protocol: z.number(),
  projects: z.array(z.string()),
  maxTasks: z.number(),
  /** Every task this worker has a record of, so the hub can spot what it has missed. */
  tasks: z.array(
    z.object({
      id: z.string(),
      project: z.string(),
      state: z.enum([...activeStates, ...finalStates]),
      branch: z.string().optional(),
      /** Its latest event. */
      seq: z.number(),
      /** Events that no hub has confirmed yet, so they still follow. */
      unsent: z.boolean(),
    }),
  ),
});
export type Hello = z.infer<typeof hello>;

const agentList = z.array(z.object({ id: z.string(), ready: z.boolean(), detail: z.string(), expires: z.string().optional() }));
export type AgentReport = z.infer<typeof agentList>;
/** What the hub needs to know to pick a host. Sent when it changes. */
const condition = z.object({
  type: z.literal("condition"),
  portable: z.boolean(),
  savingPower: z.boolean(),
  /** Missing while the host is still checking. */
  agents: agentList.optional(),
});
export type Condition = Omit<z.infer<typeof condition>, "type">;

const planLimit = z.object({
  /** The time it covers, such as "5 hours", and what it is for if that isn't everything. */
  name: z.string(),
  /** In percent. */
  used: z.number(),
  /** When it starts again, in milliseconds. */
  resets: z.number().optional(),
});
export type PlanLimit = z.infer<typeof planLimit>;
const agentUsage = z.object({
  id: z.string(),
  plan: z.string().optional(),
  limits: z.array(planLimit),
  /** Why there are no limits to show. */
  problem: z.string().optional(),
});
export type AgentUsage = z.infer<typeof agentUsage>;

export const hostName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "use letters, digits, dots and hyphens");

export const joinRequest = z.object({
  type: z.literal("join"),
  protocol: z.number(),
  code: z.string(),
  key: z.string().regex(/^[0-9a-f]{64}$/),
  name: hostName,
  projects: z.array(z.string()),
  agents: agentList,
});
export type JoinRequest = z.infer<typeof joinRequest>;

export const joinReply = z.discriminatedUnion("type", [
  z.object({ type: z.literal("joined"), name: z.string() }),
  z.object({ type: z.literal("refused"), reason: z.string() }),
]);
export type JoinReply = z.infer<typeof joinReply>;

const pile = z.object({ names: z.array(z.string()), bytes: z.number() });
const kept = z.array(z.object({ name: z.string(), why: z.string() }));
/** What a finished task still has on its host. A size is missing if it has none of that. */
const leftBy = z.object({ id: z.string(), project: z.string(), branch: z.string().optional(), treeBytes: z.number().optional(), fileBytes: z.number().optional() });
const survey = z.object({ type: z.literal("survey"), id: z.string(), trees: pile, files: pile, general: pile, kept, about: z.array(leftBy) });
export type Survey = Omit<z.infer<typeof survey>, "type" | "id">;
const cleaned = z.object({ type: z.literal("cleaned"), id: z.string(), removed: z.object({ trees: z.number(), files: z.number(), general: z.number() }), kept });
export type Cleaned = Omit<z.infer<typeof cleaned>, "type" | "id">;

/** What had to stay, by the ID of its task. */
const discarded = z.object({ type: z.literal("discarded"), id: z.string(), kept });
export type Discarded = z.infer<typeof discarded>["kept"];

const pullState = z.object({
  url: z.string(),
  /** When it was merged or closed, in milliseconds. Missing while it is open. */
  ended: z.number().optional(),
  /** Which of the two it was. */
  merged: z.boolean().optional(),
});
export type PullState = z.infer<typeof pullState>;

/** Without a time, there is no release yet, or GitHub didn't answer. The problem is one that won't go away by itself. */
const releaseAnswer = z.object({ type: z.literal("release"), id: z.string(), tag: z.string().optional(), at: z.number().optional(), unsure: z.boolean().optional(), problem: z.string().optional() });
export type ReleaseAnswer = Omit<z.infer<typeof releaseAnswer>, "type" | "id">;

const pullDetails = z.object({
  title: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  draft: z.boolean(),
  base: z.string(),
  /** The base is the repository's main branch, and not that of an earlier task. */
  toMain: z.boolean(),
  /** Its latest commit. */
  head: z.string(),
  conflicts: z.boolean(),
  checks: z.object({ failed: z.number(), running: z.number(), all: z.number() }),
  /** Missing if no review stands in the way. */
  review: z.enum(["CHANGES_REQUESTED", "REVIEW_REQUIRED"]).optional(),
  /** How it would be merged. */
  method: z.enum(MERGE_METHODS),
  /** Commits of the task that only its Mac has. */
  unpublished: z.number(),
});
export type PullDetails = z.infer<typeof pullDetails>;
/** How a pull request is now, and why something couldn't be done, in words for you. */
const pullAnswer = z.object({ type: z.literal("pull"), id: z.string(), pull: pullDetails.optional(), problem: z.string().optional() });
export type PullAnswer = Omit<z.infer<typeof pullAnswer>, "type" | "id">;

export const toHub = z.discriminatedUnion("type", [
  hello,
  condition,
  /** Projects were added or removed since the hello. */
  z.object({ type: z.literal("projects"), projects: z.array(z.string()) }),
  z.object({ type: z.literal("event"), taskId: z.string(), seq: z.number(), event: taskEvent }),
  z.object({ type: z.literal("usage"), id: z.string(), agents: z.array(agentUsage) }),
  survey,
  cleaned,
  discarded,
  /** Only those that GitHub answered for. */
  z.object({ type: z.literal("pulls"), id: z.string(), states: z.array(pullState) }),
  releaseAnswer,
  pullAnswer,
]);
export type ToHub = z.infer<typeof toHub>;

/** Between the active hub and one that stands by. */
export const fromStandby = z.discriminatedUnion("type", [
  z.object({ type: z.literal("follow"), protocol: z.number(), address: z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/) }),
  z.object({ type: z.literal("applied"), number: z.number() }),
]);
export const toStandby = z.object({ type: z.literal("copy"), number: z.number(), database: z.string(), memory: z.string() });
export type ToStandby = z.infer<typeof toStandby>;
