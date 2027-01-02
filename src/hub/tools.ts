import { z } from "zod";
import { MODEL_NAMES } from "../agents/profiles.ts";
import { PERSONAL, REASONING } from "../protocol.ts";
import { MAX_FACT_LENGTH } from "./memory.ts";
import { tracking } from "./notebook.ts";
import { REPEATS } from "./times.ts";

const taskId = z.string().describe("The task's 6-character ID");
const files = z.array(z.string()).optional().describe("IDs of files from earlier messages to pass along. Files with the current message go along by themselves.");

const at = z.string().describe("When, in the user's local time, like 2026-12-31T09:00. For a repeated one, the first time");
const repeat = z.enum(REPEATS).optional().describe("Only if it should happen again and again. weekly and monthly keep the day of the first time");

const after = z.string().describe("Only for work that builds on earlier work: the ID of the task or research it follows. It starts once that is done, or now if it already is, and is told what came out of it. An ID that is still waiting works too");

/** Everything Cortana can do. Its session has no other tools. */
export const TOOLS = {
  start_task: {
    description: "Starts an agent in a new thread, on its own branch of a project or in the personal space. Returns the task's ID, Mac and thread, or why it can't start.",
    input: z.object({
      project: z.string().describe(`The project's name, or "${PERSONAL}" for work that belongs to none`),
      title: z.string().max(80).describe('What the task does, in 3 to 7 words, like "Fix login redirect". Names the thread and branch.'),
      prompt: z.string().describe("Everything the agent needs. It sees nothing else of this conversation."),
      kind: z.enum(["light", "heavy", "review"]),
      model: z.enum(MODEL_NAMES),
      reasoning: z.enum(REASONING),
      review_of: z.string().optional().describe("For a review of a task's work: that task's ID"),
      branch: z.string().optional().describe("For a review of a branch that isn't from a task here"),
      plan: z.boolean().optional().describe("True only if the user asks to see or agree on a plan before anything is built. The agent then changes nothing until build_plan"),
      host: z.string().optional().describe("Only if the user named a Mac, or the work depends on a branch that is on one"),
      after: after.optional(),
      files,
      at: at.optional().describe("Only to start it later, in the user's local time, like 2026-12-31T02:00. For a repeated one, the first time"),
      repeat,
    }),
  },
  remind: {
    description: "Reminds the user of something later, with a ping in the alerts channel.",
    input: z.object({ text: z.string().min(1).max(1500).describe("What the reminder says, addressed to the user"), at, repeat }),
  },
  research: {
    description: "Looks something up on the web in the background, now or later, and posts what it finds. It can't see projects or change anything.",
    input: z.object({
      title: z.string().max(80).describe("What it is about, in 3 to 7 words"),
      prompt: z.string().min(1).describe("What to find out. It sees nothing else of this conversation."),
      model: z.enum(["opus", "haiku"]).describe("haiku for simple checks and anything that repeats often, otherwise opus"),
      after: after.optional(),
      at: at.optional().describe("Leave out to start now. Otherwise the user's local time, like 2026-12-31T09:00"),
      repeat,
      post_to: z
        .enum(["here", "alerts", "ping"])
        .optional()
        .describe("here is this channel, the default without `at`. alerts is the default for scheduled discoveries in Insights or the main channel. ping also notifies the user there, only if they ask to be pinged, alerted or notified"),
      only_if_new: z.boolean().optional().describe("True if the user only wants to hear when something has changed or happened"),
    }),
  },
  brief: {
    description: "Posts a brief: which tasks ended, what needs the user, what is running and planned, and plan usage. Without a time it comes now, in this channel. With one it goes to Insights or the main channel, including weekly summaries.",
    input: z.object({ at: at.optional().describe("Leave out for one now. Otherwise the user's local time, like 2026-12-31T08:00. For a repeated one, the first time"), repeat }),
  },
  follow_up: {
    description: "Wakes you once a task or research is done, so that you can do something then: archive or message another task, start or stop something, or tell the user how it went. Use it instead of asking the user to tell you when something is done. For work that builds on it, use after in start_task or research.",
    input: z.object({
      after: z.string().describe("ID of the task or research to wait for. One that still waits itself works too"),
      title: z.string().max(80).describe('What you will do, in 3 to 7 words, like "Archive the old thread"'),
      text: z.string().min(1).max(2000).describe("What the user wants you to do then, as a note to yourself, with their conditions and the IDs of all tasks it is about. You may have forgotten this conversation by then."),
    }),
  },
  cancel_schedule: {
    description: "Cancels a reminder, research, a brief, a scheduled task, a follow-up or work that waits for other work, repeats included. To change one, cancel it and make a new one.",
    input: z.object({ id: z.string().describe("Its ID, from the list in <now>") }),
  },
  message_task: {
    description: "Sends a message to a task's agent. Works while it is running and after it has finished, when it continues on the same branch.",
    input: z.object({ task: taskId, text: z.string(), files }),
  },
  build_plan: {
    description: "Gives the user's go-ahead for a task's plan, so its agent starts building. Only when the user clearly says so. Changes and questions about the plan go through message_task.",
    input: z.object({ task: taskId, text: z.string().optional().describe("Anything the user added to the plan along with the go-ahead") }),
  },
  task_status: {
    description: "Lists recent tasks, finished ones included, with their state, branch, Mac and thread.",
    input: z.object({}),
  },
  read_task: {
    description: "Reads the latest messages in a task's thread: what its agent reported, asked and was told. Works while it is running and after it has finished.",
    input: z.object({ task: taskId }),
  },
  read_research: {
    description: "Reads what finished research found, in full. Only when the user asks about those findings, never on your own initiative.",
    input: z.object({ id: z.string().describe("The research's 6-character ID, from the list in <now>") }),
  },
  waiting_on_user: {
    description: "Lists what can't go on without the user (agents' questions, plans to approve, failed tasks), and apart from that the finished sessions that are still open, with draft pull requests. Can also take things off that list.",
    input: z.object({ clear: z.array(z.string()).optional().describe('Leave out to see the list. Task IDs to take off it, or ["all"], only when the user says they are done with them') }),
  },
  plan_usage: {
    description: "Looks up how much of the user's Claude, Codex and Antigravity plans is used on each Mac, and when each limit resets. Takes up to a minute. Discord turns times like <t:1767225600:R> into words, so pass them on exactly as they are.",
    input: z.object({}),
  },
  stop_task: { description: "Stops a queued or running task.", input: z.object({ task: taskId }) },
  archive_tasks: {
    description: "Closes the Discord threads of finished tasks. Branches and work are kept, and writing in a thread opens it again. Only when the user asks for it.",
    input: z.object({ tasks: z.array(z.string()).min(1).describe('Task IDs, or ["all"] for every finished task') }),
  },
  join_voice: {
    description: "Joins a voice channel and listens to the user there until they leave. What they say arrives as messages. Only when the user asks for it.",
    input: z.object({ channel: z.string().optional().describe("The voice channel's name. Leave out for the one the user is in") }),
  },
  take_notes: {
    description: "For when the user wants to think out loud in the voice channel. While notes are taken, what they say there isn't answered or acted on. It arrives as one message once they are done.",
    input: z.object({ action: z.enum(["start", "finish", "drop"]).describe("finish when they say that they are done, drop to throw the notes away") }),
  },
  talk_to_task: {
    description: "In the voice channel, puts the user through to a task's agent. What they say then goes straight to it, until they say \"back to Cortana\". Only when the user asks to talk to it directly; use message_task to pass on a single thing.",
    input: z.object({ task: taskId.optional().describe("The task's 6-character ID. Leave out to have the user talk to you again") }),
  },
  auto_join: {
    description: "Sets one voice channel that you join by yourself whenever the user enters it, or turns that off. Only when the user asks for it.",
    input: z.object({ on: z.boolean(), channel: z.string().optional().describe("With on: the voice channel's name. Leave out for the one the user is in") }),
  },
  mute_voice: {
    description: "Stays in the voice channel but ignores what the user says there, until they say your name. Can also undo that.",
    input: z.object({ on: z.boolean().describe("true to stop listening for now, false to listen again") }),
  },
  leave_voice: { description: "Leaves the voice channel and stops listening.", input: z.object({}) },
  track: {
    description: "Keep a searchable notebook of standing goals, commitments, project decisions and outcomes. Add needs kind and text. Use an ID for changes. List filters by project, kind or words. This never starts work or sets a reminder.",
    input: tracking,
  },
  remember: {
    description: "Saves one lasting fact.",
    input: z.object({ fact: z.string().describe(`One short sentence, under ${MAX_FACT_LENGTH} characters`) }),
  },
  forget: {
    description: "Removes one saved fact.",
    input: z.object({ fact: z.string().describe("The fact's exact text") }),
  },
} as const;

export type ToolName = keyof typeof TOOLS;
export type ToolInput<N extends ToolName> = z.infer<(typeof TOOLS)[N]["input"]>;
/** What to start, without when. */
export type TaskRequest = Omit<ToolInput<"start_task">, "files" | "at" | "repeat" | "after">;
/** What each tool does. The text goes back to Cortana. */
export type ToolHandlers = { [N in ToolName]: (input: ToolInput<N>) => string | Promise<string> };

/**
 * What came of starting work. `refused` means that nothing was made, so it can be tried again. `failed`
 * means that it has a place in a thread, which says why, so trying again would only make another one.
 */
export interface Launch {
  outcome: "started" | "refused" | "failed";
  text: string;
}

/** Checks a call before running it, since it comes from a model. */
export async function callTool(handlers: ToolHandlers, name: string, input: unknown): Promise<string> {
  if (!Object.hasOwn(TOOLS, name)) return "There is no such tool.";
  const known = name as ToolName;
  const parsed = TOOLS[known].input.safeParse(input);
  if (!parsed.success) return `That call isn't valid:\n${z.prettifyError(parsed.error)}`;
  return (handlers[known] as (input: unknown) => string | Promise<string>)(parsed.data);
}
