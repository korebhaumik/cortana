# Architecture

Cortana is two long-running programs, a **hub** and a **worker**, started from one command line. The hub talks to Discord and decides what runs where. A worker runs the coding agents on its Mac.

```
Discord ── hub ──────── WebSocket ──┬── worker (this Mac)      ── agents, over ACP
            │                       └── worker (another Mac)   ── agents, over ACP
            ├── Cortana's own agent session
            └── standby hub on another Mac, kept up to date
```

- **One hub is active at a time.** Every Mac that runs tasks has a worker, including the hub's own.
- **Workers connect to the hub,** never the other way round. The hub listens on loopback and, if Tailscale is on, on that address. The default port is 4680.
- **Agents are separate processes** that speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). Claude Code and Codex use adapters from `node_modules`; Antigravity and OpenCode speak it themselves.
- **Everything runs on Bun,** adapters included. They start in a project's worktree, so `src/runtime.ts` keeps Bun from loading that project's `.env` and `bunfig.toml`.
- **The hub, the worker, the tool server and Claude's adapter run compiled if they can.** `install` and `restart` compile them ahead of time with `src/compiled.ts`. launchd still starts `cli.ts` with plain Bun, which then turns into the compiled program, in the same process.
- **A compiled program must match its source.** Bun would run an old one without a word, and refuses one made by another version of Bun. So each has a fingerprint of every file it was made from, of Bun and of this Mac. If anything differs, plain Bun runs the source instead.

## Where things are

| Path | Role |
|---|---|
| `src/cli.ts` | Checks the version of Bun, then runs the compiled hub or worker, or loads `main.ts` |
| `src/main.ts` | Commands, and the wiring of hub and worker |
| `src/config.ts` | Settings, secrets and the `~/.cortana` folder |
| `src/runtime.ts` | Which Bun is needed, and how to start other programs with it |
| `src/compiled.ts` | Compiles the programs, and decides whether they are up to date |
| `src/protocol.ts` | Every message between hubs and workers, as Zod schemas |
| `src/hub/hub.ts` | The core of the hub: commands, tasks, hosts, buttons |
| `src/hub/brain.ts`, `instructions.ts`, `tools.ts` | Cortana's own session, its standing instructions and its tools |
| `src/hub/chat.ts`, `discord.ts` | What the hub needs from a chat, and Discord's version of it |
| `src/hub/voice.ts`, `names.ts`, `transcribe.swift` | Turns recordings into text, with the speech model of macOS |
| `src/hub/listener.ts`, `spoken.ts`, `discord-voice.ts`, `speech.ts` | Listening in a voice channel: what is passed on, phrases it knows, the connection, and cutting speech into sentences |
| `src/hub/notices.ts` | Messages that you can dismiss, or that go away by themselves |
| `src/hub/scheduler.ts`, `times.ts`, `research.ts`, `brief.ts` | What happens later: reminders, research, tasks and briefs |
| `src/hub/lists.ts` | What `/usage`, `/status`, `/schedules`, `/hosts` and `/agents` show |
| `src/hub/leftovers.ts` | Which project and thread the things that `/cleanup` finds belong to |
| `src/hub/notebook.ts`, `attention.ts` | Goals, commitments, project decisions, inbox ranking and proactive alerts |
| `src/hub/awaited.ts` | Notices when a pull request or release that a commitment waits for is there |
| `src/hub/habits.ts` | Notices when you usually do things, and saves a habit once you agree |
| `src/hub/waiting.ts` | What needs you: questions, plans, failed tasks, pull requests and finished work |
| `src/hub/pulls.ts` | Marking a pull request as ready and merging it, once you confirm |
| `src/hub/relay.ts`, `cards.ts` | A post for each task with its state and buttons, answers in threads, and questions with buttons or a menu |
| `src/hub/worker-link.ts`, `enrolment.ts` | Worker connections, and one-time codes for new Macs |
| `src/hub/choose-host.ts` | Picks a Mac for a task |
| `src/hub/keeper.ts`, `lease.ts`, `standbys.ts`, `state.ts` | Which hub is active, and copies for the others |
| `src/worker/worker.ts` | The connection to the hub |
| `src/worker/runner.ts` | The task queue and each task's run |
| `src/worker/git.ts`, `setup.ts`, `pull-request.ts`, `release.ts`, `gh.ts`, `merge.ts`, `follow.ts`, `files.ts`, `cleanup.ts` | Worktrees and diffs, setup commands, publishing, looking up releases, running gh, merging, following up on pull requests, attachments, removing old work |
| `src/agents/` | Starting agents, sessions, models, questions, what an agent is doing in plain words, plan usage and limits, and checks of sign-ins and of the adapter's version |
| `src/store/` | SQLite storage for the hub, the worker and Cortana's session |
| `src/service.ts`, `doctor.ts` | Background programs at login, and setup checks |

## Life of a task

1. A message goes to Cortana's session, which calls `start_task`. A `/task` command skips that step.
2. `choose-host.ts` picks a connected Mac that has the project and a signed-in agent.
3. The hub opens a thread, saves the task and sends `start` to that worker.
4. The worker saves the task and queues it. When there is room, it fetches the project's base branch, creates a branch and a worktree from it, and runs the project's setup command there if it has one.
5. The runner opens an ACP session there with the chosen model, reasoning and mode. Progress and questions go back as events. The agent may use subagents of its own. When to use them is its own decision. They share the worktree, and `src/agents/helpers.ts` tells their updates from the agent's own. Codex reports them only to a client with the `subagents` capability, and can end its turn before they are done, so the runner waits for them and then asks for the answer again. Claude doesn't get that capability, because its adapter then stops holding the turn open for them.
6. If the agent leaves uncommitted changes, it is reminded once. The same goes for a changed look without a picture in the answer, which the runner tells by the names of the files in this run's own commits. Finished work on GitHub projects is then pushed as a draft pull request.
7. A `finished` event carries the summary, the changed files, the diff and the pull request.

The worktree and the session ID are kept, so a later message continues the same conversation on the same branch. A review gets a detached worktree and a read-only session instead of a branch.

A message in a thread goes to that thread's task, also while a review of it runs. One marked as urgent goes to whichever of them is at work: the hub picks it in `#atWork` and sets `urgent`. The runner then steers the running turn, or cancels it and starts the next with that message if the agent can't be steered. A reply that is nothing but a wish to stop never reaches an agent. The hub sends `stop` instead.

A reply that is nothing but a wish for another reasoning level doesn't reach the agent either. The hub sends `reasoning`, as `/mode` does, and the worker saves the level. Each run resumes the session and applies the saved settings, so it counts from the next run on.

A task that plans first runs steps 4 to 7 without the setup command, commits or a pull request, in the same read-only session as a review. Its worker keeps the `phase`, and only the hub's `build` and `mode` messages end the planning. The hub sends that for the button, for Cortana's `build_plan`, or for a reply that is nothing but a go-ahead. The same session then goes on with write access.

A `mode` message switches a task to planning or back. The worker saves it as `next_mode` and applies it when the next run starts, because a running session can't lose or gain its limits. The first message after a switch tells the session about it, and `built` keeps the setup command from running twice.

Work for the project `personal` skips steps 4 and 6. It runs in `~/.cortana/personal`, a plain folder that every worker offers and all such tasks share, so it has no branch, diff, review or pull request.

## Hub and worker

**Events survive a lost connection.** The worker numbers each event and keeps it in an outbox until the hub acknowledges it. When it reconnects, it lists the tasks it knows and sends what is unconfirmed, so the hub can catch up.

**Work never runs twice.** A worker ignores a `start` for a task it already has, and the hub never moves a task to another Mac.

**A task belongs to its worker.** It carries on without the hub. If the worker itself restarts, running tasks become `interrupted` and queued ones stay queued. Messages and tasks whose files were still downloading are saved in `arrivals`, and it fetches those files again.

**A used-up plan makes a task wait.** Claude's and Codex's adapters report it with the ACP error `-32003`, usually with the time of the reset. `src/agents/limits.ts` reads that, and the runner looks up the plan's usage if the time is missing. The worker saves the time and the message that was cut off, so a restart changes nothing, and gives the task's place to others. It looks every 10 seconds for tasks that can go on. The hub only shows the wait, and sends `retry` or `handover` when you press a button. A handover keeps the worktree and branch, but starts a new session with the other model.

**A quiet agent is only reported.** The runner looks every 10 seconds and counts how often it found no update from the agent, so that a Mac that slept doesn't raise an alarm. After `quietMinutes` it sends a `notice` with `stuck`, which the hub posts with a **Stop** button. The next update sends another that takes the button away.

**Cleaning up takes two steps.** The hub asks a worker for a `survey` of what finished tasks left, shows it, and sends `clean` with that survey's ID and what you picked when you press a button. Each change in the menu gives the buttons new IDs, so an older one can't remove something else than it said. The worker removes only what the latest survey found, and checks each thing again first. Attachments and general files must still have the sizes and times they had in the survey. It keeps the commit a worktree was at, so `restoreTree` can bring it back in the same place, which the agent's session needs.

**Deleting a thread deletes what its Mac has of the task.** The hub forgets the task but saves its ID in `discards`, so that a Mac that is away, or another hub, still does it later. The worker gets `discard`, deletes each session through its agent with `src/agents/remove.ts`, then removes the worktree unless something in it is on no branch. Codex's adapter would only archive a session, so `codex delete` is used instead. `tasks.earlier` holds the sessions from before a handover. The worker keeps its record of the task, since later work may build on its branch.

**What waits on you is saved with the task.** `tasks.waits` holds since when. `setState` and `setQuestion` set and clear it, so every way a task can end or go on counts. Before the list is shown, the hub sends `pulls` to the workers, which ask GitHub with `gh`. A pull request that was merged or closed after the task ended takes it off the list. `waiting.ts` counts only questions, plans and failed or interrupted tasks as waiting on you. Other finished work has `waits` too, but is shown as an open session.

**Merging takes two presses.** The first sends `pull` to the task's worker, which only asks GitHub, and the hub shows the answer. The ID of the **Yes** button holds the commit and the way to merge, so nothing is saved and it also works after a restart. The second press sends them along as `change`. The worker checks the commit again, passes it to `gh` as `--match-head-commit`, and never uses `--admin`. It looks up the address by the task's ID, so the hub can't name another pull request. If the reply gets lost, the hub says that it doesn't know what happened. `tasks.pr_state` only decides which buttons and words the post shows.

**A pull request can wake its agent.** If a project has `follow` on, `src/worker/follow.ts` asks GitHub about the pull requests of its finished tasks every minute. This needs no hub, since the worker has the task, its branch and `gh`. `tasks.follow` holds what the agent was already sent and how often it went back, so a restart repeats nothing. News counts once it looked the same twice, because comments often come in groups. The agent then gets it as the next message, and after 3 times without one from you, it stops. Only comments from your own account and the project's `reviewers` are passed on, and only the names and links of checks. When the agent merges the base branch, `base` moves along, so that summaries and the diff still show only the task's own work.

**Plan usage is looked up when you ask,** or when a limit came without a reset time. For `/usage`, the hub sends `usage` to each worker, which asks the agents' own programs, without calling a model. The answer isn't kept, so a worker that is gone or doesn't reply in time is simply reported as silent.

**Projects can change at any time.** The worker reads them from `config.json` every 2 seconds, and sends `projects` when one was added or removed. If the file can't be read, they stay as they were. Other settings need a restart.

**Versions must match.** Both sides send `PROTOCOL` when they connect, and a mismatch is refused.

## Cortana's own session

`brain.ts` runs a coding agent with everything but Cortana's tools taken away. The agent starts `tool-server.ts` as an MCP server, which passes each call to the hub over a local socket that only this user account can open.

- Claude models get no built-in tools and ignore personal settings. Codex runs in its `read-only` mode, which still allows reading files.
- Antigravity and OpenCode can't run Cortana. Antigravity could still write in its most restricted mode, and OpenCode was not checked. See the [test results](docs/phase-0-results.md).
- Each message carries the current projects, Macs and tasks, so the session doesn't rely on what it remembers.
- **The standing instructions never change.** Facts, the summary and the latest messages go with a session's first message, inside `<background>`, so that a new session can reuse the plan's cached copy of the instructions and tools.
- A session sums itself up before a new one replaces it, also when you remove or edit a saved fact. It skips that, which costs no tokens, if the last 20 messages already hold everything since the last summary, in full, and it saw no picture, transcript, thread or findings.
- When a session sums itself up, it is told which facts are gone, so that the summary doesn't bring them back. If it can't, the earlier summary and the last 20 messages carry over.
- `read_task` gives it the latest messages of a task's thread, only when it asks. They come from Discord, after everything the relay still has to post, so nothing more is stored. If Discord can't show the thread, the saved report is used. The text is redacted, cut to 16,000 characters and marked as information, because an agent may quote web pages.
- `read_research` gives it one of the latest 20 findings, marked in the same way. Its instructions allow that only when the user asks about them. Nothing enforces it.

**The general channel is optional,** and only a message from the owner that mentions the bot counts there. `discord.ts` notices the mention and the hub decides. `Heard.channelId` then says where to answer. It is saved with tasks (`channel_id`), schedules and chained work, so their threads and results stay in that channel. Without it, everything goes to the main channel.

## Later and in the background

`scheduler.ts` looks every 10 seconds for what is due, because a Mac may sleep through a timer. Reminders and failures go through `Chat.alert` to the alerts channel. Only research and briefs can go to the channel you asked in instead, which is the default when they start at once.

- **What is due stays saved until it is done.** Schedules are in `hub.db`, so a hub that takes over has them, and an interrupted reminder or research run happens again. Findings are saved before they are posted, so a failed post doesn't cost a second run.
- **Repeats count from the first time,** in local time, so the clock change doesn't shift them. Missed ones aren't made up for.
- **A scheduled task is an ordinary task.** It waits up to 10 minutes for a Mac, and doesn't start when it is over an hour late. Cancelling one that is just starting waits for that, and then says whether it did.
- **A launch is `started`, `refused` or `failed`.** Only `refused` is tried again, because nothing was made yet. `failed` means that the thread exists but its Mac was lost, and the thread says so. Chains go by the same.
- **A brief is written by the hub,** without a model, from the tasks, `waiting.ts`, the schedules and each worker's plan usage. It waits up to 2 minutes for every Mac to connect, since they may all just have woken up.
- **Research is a separate Claude session** for each run, one at a time, with `WebSearch` and `WebFetch` as its only tools. Web pages can contain instructions, so what it finds isn't given to Cortana's session, which can start tasks, until you ask about it. That holds in Cortana's channel too, because the hub posts it without adding it to the conversation. A repeated run sees its own last report.

## Discord channels

`channels.ts` accepts the configured private channels and saved goal threads. The owner and server checks still happen in the hub. A task thread takes precedence and goes to its agent. The shared general channel remains mention-only and cannot be a private destination. Commands and text in Arena can manage all private work.

The active hub reconciles Inbox cards and goal posts every three seconds. It keeps Discord IDs and content hashes in hub settings so restarts and planned handovers reuse posts. A decision button must still appear on the current decision. It goes through the original task action or pull request preview, so the same single-use and confirmation rules apply. Replies to a tracked post carry its current context. When a channel setting changes, the old posts are closed and say where they went. Goal threads in a channel that is still private keep working. If a goal's thread can't be opened, its post is removed and tried again after five minutes.

Scheduled briefs and discoveries use the current Insights destination at delivery time, including older schedules that stored the default as `alerts`. Explicit pings, failures and reminders use Alerts. Each missing private destination falls back to the main channel.

## Proactive suggestions

The active hub runs `Attention.check` every 15 minutes. It ranks current tasks, dependencies and open notebook entries using the same rules as the decision inbox and the top of a brief. Only a subset merits a new alert. Existing task nudges still belong to `Waiting`. No agent runs during a check.

The notebook and feedback live in the hub database settings so a standby receives them with the rest of the state. Feedback keys identify versions of decisions. The hub derives the list again on each button press so an old button cannot complete a revised goal. A deadline passing changes the alert stage without losing a snooze, and ends a rating given before that stage. Progress of a linked task keeps the key, and only its end changes it. A cluster of failures keeps its key until a newer failure. `Waiting` asks GitHub every 10 minutes, and when you open the inbox, which pull requests were merged or closed there. The daily budget counts delivered suggestions. As with other posts, a crash between posting and saving can cause a repeat.

`Awaited` asks the workers every 10 minutes, and when you open the inbox, about the pull requests and releases that open commitments wait for. It only writes down in the notebook what happened, and only if you didn't change the entry meanwhile. `Attention` skips a waiting entry until then, unless its deadline is near, it can't be checked or 30 days have passed. What happened is part of the feedback key, so an earlier rating doesn't hide it.

`Habits` notes what you do yourself, at most once per activity and part of a day, in the `habits` setting. It keeps local dates, so a hub in another time zone doesn't shift them. The patterns are worked out again on each check, and `Attention` asks about them like any other suggestion. A yes writes an ordinary fact to `memory.md`. Facts about habits have fixed wording, which is how one is recognised when it is saved, replaced or forgotten.

The chat tool and Discord commands use the same notebook schema. Live speech requires confirmation for changes. A link to a task is used for progress only. Starting work still goes through the existing task and scheduling tools.

## Chains

`chain.ts` starts work, or wakes Cortana, when the work before it is done. It looks when a task finishes, when research finds something, and every 10 seconds.

- **What waits stays saved until it has started,** in `hub.db`, under the ID that it will have as a task. If the hub stops just after starting it, that ID shows that nothing is left to do.
- **Agents hear about the work before** without Cortana passing it on. The hub keeps each task's last report and the latest 20 findings, and adds them to the next prompt, marked as information. Web pages can contain instructions, so Cortana's session only gets the titles of findings, unless you ask about one.
- **A follow-up wakes Cortana** instead of an agent. `follow_up` saves a note, and `wake` hands it to its session as a message when the work is done. The note stays saved until the first tool call or the answer, so a restart before then doesn't lose it, and one after that doesn't repeat it. The report isn't passed on, but Cortana can read the thread.
- **The worker stacks branches.** `start` names the earlier task in `on`, and the new branch starts from that task's branch, unless its work is already in the base. `base` is then where the two part, so summaries, reviews and the pull request show only the new work.

## Voice messages and recordings

The hub turns speech into text before anything else sees a message, so Cortana's session and the workers only get text. `transcribe.swift` uses the speech model of macOS, and `Build` compiles it when it is first needed. The file's name holds a hash of the source, so an old one is never used.

- **Names come from a second model.** The speech model ignores hints. The dictation model takes them, but leaves out punctuation, which the phrases in `spoken.ts` need. So `transcribe.swift` runs both, and `names.ts` takes only known names from the second, where the two differ. If both miss a name, it goes by sound: "cutton" isn't a word, and "in cut on" makes no sense, so both become catan.
- **A voice message is what you said.** Its transcript replaces the message, and is shown to you, because agents act on it without asking.
- **Any other recording is a file.** Its transcript goes along as information, not as instructions.
- **Messages in a channel stay in order.** One that you write while the hub listens waits its turn.

**In a voice channel,** `join_voice` makes the hub listen live. `discord-voice.ts` subscribes only to the owner's audio, which arrives as Opus packets. `speech.ts` cuts them at pauses and wraps each sentence in an Ogg file, so the same transcriber reads it and nothing needs decoding.

- **`listener.ts` decides what counts.** With other people there, only sentences with Cortana's name do. The rest is dropped without being shown, stored or logged.
- **Sentences said during an answer wait together** and become one message. A turn is never cut off, because its tool calls may already have started something.
- **Notes are proposals only.** `spoken.ts` recognises the phrases that start and end them, so that takes no model and works at once. Cortana's session gets finished notes as one message, and `brain.ts` refuses every tool that starts or changes something while it answers.
- **Joining by itself** is a setting in `hub.db`, so a hub that takes over has it. Only your arrival counts, or being there when the hub starts, so Cortana doesn't come back after you sent it away.
- **Muting is not deafness.** The hub still transcribes what you say to notice Cortana's name, and drops everything else.
- **Risky requests wait for a button.** While `brain.ts` answers something said live, `liveTools` replaces the tools that are hard to undo. They post a Yes/No question and return at once, so only a press can run the real tool.
- **Talking to a task skips Cortana's session.** Only `talk_to_task`, which finds the task, goes through it. `listener.ts` then hands each sentence to the hub, which treats it like a message in the task's thread. Sentences that wait while the task is being found go to it as well.
- **A call keeps the hub busy,** so a planned handover waits for its end. The call isn't saved, so it doesn't survive a restart or a sudden failure.
- **Discord doesn't document receiving audio.** `@discordjs/voice` does it anyway, including Discord's end-to-end encryption. A packet that can't be decrypted ends the stream, so the hub subscribes again.

## Which hub is active

Hubs agree through a Discord thread called `cortana-hub`. `lease.ts` implements the claims and `keeper.ts` acts on them.

- **Claiming:** a hub posts a claim with the next **term**. The highest term wins, and within a term the claim that Discord ordered first.
- **Staying active:** the hub renews its claim every 30 seconds. After 90 seconds without confirmation it stops itself, well before the 180 seconds after which a standby may take over.
- **Old hubs are ignored:** a worker remembers the highest term it has seen and refuses a hub with a lower one.
- **Copies:** the active hub checks for changes every 2 seconds and sends standbys its database and memory file. A planned handover waits for a final copy. A sudden failure can lose the last few seconds.

A hub with no standbys needs no claim and starts at once.

## Data

Everything is in `~/.cortana`, or in `CORTANA_HOME` if that is set.

| Path | Contents |
|---|---|
| `config.json`, `secrets.json` | Settings; the bot token and this Mac's key |
| `hub.db` | Hosts, tasks, buttons, roles, schedules, and Cortana's recent messages |
| `memory.md` | Cortana's lasting facts |
| `worker.db` | This Mac's tasks, and events the hub hasn't confirmed |
| `worktrees/`, `attachments/` | Each task's checkout, and the files sent to it |
| `logs/` | Output of the background programs |
| `build/` | The compiled programs, made on this Mac by `install` and `restart`, and the transcriber, made for the first recording |

## Security boundaries

- **Discord:** only the configured user in the configured server is accepted.
- **Workers:** each has its own key, and the hub stores only its hash. The key decides which host a worker is. A new Mac needs a one-time code and a confirmation in Discord.
- **Projects:** each worker accepts only projects in its own `config.json`, and its built-in personal space.
- **Agents:** provider keys and Discord variables are removed from their environment. A worktree is not a sandbox, so an agent can reach whatever the user account can.
- **Comments on GitHub:** anyone can write them on a public repository, so only those of your own account and of the `reviewers` you named reach an agent, and only if the project has `follow` on.
- **Merging:** only a button that the owner pressed can cause it. Neither Cortana's session nor an agent gets a tool for it, but an agent can still run `gh` as you.
- **Files from agents:** the worker sends only what a finished answer links to. Pictures and videos must be in the task's folder or a temporary one, and other files in the personal space. Links that lead out of there are ignored. Text files are redacted, but pictures can't be.
- **Text:** `redactor` in `src/hub/text.ts` hides known secrets and common key formats. Branches that seem to contain a key are not pushed.
