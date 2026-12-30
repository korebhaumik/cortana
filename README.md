# Cortana

Tell a private Discord bot what you want, and it hands the work to the right coding agent on one of your Macs. Each task runs in its own git worktree, on its own branch.

**Works today:** Claude Code, Codex, Antigravity and OpenCode, on one or more Macs, through plain messages or slash commands. It can review finished work, pass on an agent's questions, send files both ways, and open draft pull requests.

## Set up

You need Node 24 and at least one of the four agents installed and signed in. `/agents` shows which are ready.

**1. Create the bot** in the [Discord Developer Portal](https://discord.com/developers/applications)
1. Create an application. On its **Bot** page, turn on **Message Content Intent** and turn off **Public Bot**.
2. Reset the token and keep the page open. You paste it in step 3.
3. Invite it to a private server by opening this link with your application ID in it. It can read and send messages, create threads and attach files, nothing more.
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=309237746688`

**2. Copy three IDs.** In Discord, turn on Developer Mode under Settings > Advanced. Then right-click your server, the channel for Cortana, and your own name, and choose **Copy ID** for each.

**3. Connect it.** Put the IDs in a file called `.env` in this folder. Git ignores it, and you can change the IDs there later.

```
SERVER_ID=...
CHANNEL_ID=...
USER_ID=...
```

The token is asked for separately and not shown. Don't put it in `.env`.

```bash
npm install
npm run cortana -- init
npm run cortana -- discord
```

**4. Add a project.** It must be a git repository with at least one commit.

```bash
npm run cortana -- project scratch ~/dev/projects/scratch
```

**5. Run both parts,** each in its own terminal.

```bash
npm run cortana -- hub
npm run cortana -- worker
```

**6. Keep it running.** Once that works, stop both with Ctrl+C and let macOS run them in the background. They start when you log in, and again after a crash.

```bash
npm run cortana -- install
```

- After an update or a change in `config.json`, run `npm run cortana -- restart`. A running task is interrupted by that, and gets a **Resume** button.
- `npm run cortana -- uninstall` stops both and removes them from login.
- Their logs are in `~/.cortana/logs`.
- A Mac doesn't fall asleep by itself while a task runs. A laptop still sleeps when you close its lid. A desktop that runs the hub stays awake all the time.
- After a restart of the Mac, nothing runs until you log in to it.

**Something not working?** This checks the settings, the bot and its permissions, sign-ins, projects and the background programs, and says how to fix what it finds. It changes nothing.

```bash
npm run cortana -- doctor
```

Cortana also warns you in Discord, once a day, when a Mac's Claude login has less than a week left.

## Add another Mac

One Mac runs the hub. The others only run `worker`, and connect to it over Tailscale, so nothing is open to the internet. All of them need the same version of Cortana.

1. On the new Mac, install Node 24, turn on Tailscale, sign in to the agents you want, copy this folder there and run `npm install`.
2. Run `npm run cortana -- init`, then add its projects as in step 4 above. Use the same project names on each Mac.
3. In Discord, `/hosts add` gives you a command with a one-time code. Run it on the new Mac within 10 minutes.
4. Press **Confirm** in Discord, then run `npm run cortana -- install` on the new Mac.

If a Mac has its firewall on, allow incoming connections for Node.

## Let another Mac run the hub too

Without this, Cortana is offline whenever the hub's Mac is off or asleep. With it, a second Mac keeps a copy of Cortana's memory, tasks and recent messages, and takes over. You need two Macs that are both added as above.

1. On the second Mac, run `npm run cortana -- discord`, with the same IDs and the same bot token.
2. Run `npm run cortana -- install` there. It now runs a hub too, which waits.
3. In Discord, use `/hub move` with its name to make it the main Mac, or `/hub add` if it should only stand in.

- **The main Mac** runs Cortana whenever it can. If it is gone for 3 minutes, the other one takes over and says so. When it's back, it gets Cortana back between two answers.
- **Running tasks** carry on, and report to whichever hub is active.
- **What can get lost:** if a Mac fails suddenly, the last few seconds. Cortana can't read messages you send while no hub is active, so send those again.
- **A thread called `cortana-hub`** appears in Cortana's channel. The hubs use it to agree on which one is active, so that never two answer you. Leave it there, and mute it if you like.
- `/hub remove` stops using a Mac. The bot token stays on it, so reset the token if that Mac is no longer yours.


## Use

**Just write in Cortana's channel.** For example:

- "fix the typo in the scratch readme"
- "add saved filters to tackle, on the mini, high reasoning"
- "tell the dark mode task to cover the settings page too"
- "from now on use helium for docs"

Cortana picks the model and the Mac, opens a thread, and gives its reason in one line. What you say about model, reasoning or Mac always wins.

| Kind of work | Model | Reasoning |
|---|---|---|
| Light: quick fixes, small edits, simple questions | Haiku, Sol or Helium | Medium |
| Heavy: features, refactors, hard bugs | Opus | Medium, or high if you ask or a mistake would be costly |
| Review | Sol | High |

Sonnet and OpenCode run only when you name them.

**Cortana's own session** runs in Claude Code on the hub's Mac, on Opus at medium reasoning, and uses your Claude plan. It can only start, message, stop and list tasks, and save facts. It starts a clean session after 40 messages or 6 idle hours and carries a short summary over. If it stops working, it tells you why and offers another model, and the commands below still work.

**Its memory** is `~/.cortana/memory.md`: up to 60 short facts, which you can also edit by hand. It also keeps the last 20 messages. Removing a fact doesn't remove messages that mention it, so those fade out as you keep talking.

| Command | What it does |
|---|---|
| `/task project prompt [model] [reasoning] [host]` | Starts a task and opens a thread. Defaults to Opus at medium reasoning. Part of a host's name is enough, such as `mini`. |
| `/brain [model] [reasoning]` | Shows or changes the model Cortana itself runs on. `reset` goes back to Opus, medium. |
| `/memory` | Shows what Cortana remembers |
| `/forget fact` | Removes a fact, by its number or some of its words |
| `/status` | Shows connected hosts and recent tasks |
| `/hosts list` | Shows each Mac, its projects and how busy it is |
| `/hosts add`, `remove` | Adds a Mac, or revokes its access at once |
| `/hosts pause`, `resume` | Stops or restarts giving a Mac new tasks |
| `/hosts usual project host` | Prefers a Mac for a project |
| `/hub show` | Shows which Mac runs Cortana, and which can stand in |
| `/hub move`, `add`, `remove host` | Makes a Mac the main one, lets it stand in, or stops using it |
| `/agents` | Shows which agents are installed and signed in |
| `/archive [task]` | Closes the threads of finished tasks: several IDs, or `all`. Inside a thread, no ID is needed. Branches are kept, and writing in a thread opens it again. |
| `/stop [task]` | Stops a task, or removes it from the queue. Inside its thread, no ID is needed. |

**Pictures and files.** Cortana can see pictures you send, so you can ask about a screenshot directly. For other files it only sees the name, and an agent has to open them. You can also refer to a file from an earlier message, such as "send that screenshot to the to-do task".

### In a task's thread

**Reviews.** Finished heavy work gets a **Review** button, and you can ask Cortana for a review at any time. Sol does it at high reasoning, or Opus if Sol wrote the code. The reviewer works in a separate copy and can't change files: Claude models get only reading tools and commands that change nothing, and Codex runs in its read-only mode. Helium and OpenCode can't be limited like that, so they don't review. **Send to author** passes the findings to the agent that wrote the code. Reviewing the same task again continues the same reviewer's session, so it only reads what changed. For fresh eyes, ask Cortana for a review by another model, such as Opus.

**Questions.** If an agent needs a decision, you get a ping and buttons. You can also type your answer in the thread. The time limit stands still while it waits, and after 12 hours the agent goes on without an answer. Codex asks in its last message instead, and you reply.

**Files.** Attach files to a message, in a thread or along with a request to Cortana, up to 25 MB each. They are saved in `~/.cortana/attachments` on the Mac that runs the task, outside the project. You get the full diff as a file, and long answers too.

**Draft pull requests.** If the project's `origin` is on GitHub and `gh` is signed in on that Mac, finished work is pushed and opened as a draft. Later changes update it, along with its description unless you edited that on GitHub. Cortana never pushes to the main branch and never forces a push. If it can't or shouldn't publish, the thread says why and the branch stays on the Mac. That includes commits that seem to contain a key, and local commits on your main branch that aren't on GitHub yet. To turn this off for a project, set `"pullRequests": false` beside its path in `~/.cortana/config.json`.

Reply in a task's thread to talk to its agent. If it has finished, it continues on the same branch. If it is still working, Claude Code and Codex get the message right away, and the other two get it when their turn ends.

**Which Mac?** The one you name. Otherwise it must be connected, have the project and have the agent signed in. Among those, Cortana takes the project's usual Mac, then a desktop before a laptop, then the least busy. A laptop on battery only gets tasks that name it, unless `workOnBattery` is `true` in its `config.json`.

**If a Mac restarts during a task,** the task is marked as interrupted. Press **Resume** in its thread, or reply there, to carry on with the same work.

**If a Mac drops off,** its tasks stay with it and are never started again elsewhere. The thread says so after a minute, and the result arrives when it reconnects. A `/stop` waits for it too.

| Model | Runs in | Uses |
|---|---|---|
| `opus`, `sonnet`, `haiku` | Claude Code | Its newest version |
| `sol` | Codex | The newest GPT Sol it offers |
| `helium` | Antigravity | The newest Gemini Helium it offers |
| `opencode` | OpenCode | `opencodeModel` in `~/.cortana/config.json`, by default a free model |

The task's post shows the exact model and reasoning level the agent reports. Free models may use your code for training, so check the provider's terms before giving OpenCode anything private.

## Safety

Agents work **without asking permission**. A worktree keeps changes apart, but it is not a sandbox: an agent can reach anything your account can. Anyone who controls your Discord account can give it work, so turn on two-factor sign-in there.

- Only your Discord user, in your server, is accepted.
- Finished work in projects on GitHub is pushed to a branch without asking. In a public repository, anyone can see it.
- Cortana's own session has no shell or file tools on Claude models. On `sol` it can't change files, but it could read files outside its folder, and it may have other tools you added to Codex.
- Only projects you added can be used, and each Mac checks that itself.
- Each Mac has its own key. The hub keeps only a hash of it.
- Tasks stop after 60 minutes, and one runs at a time while the rest queue. Change `taskMinutes` and `maxTasks` in `~/.cortana/config.json`.
- A Mac that stands in for the hub gets a copy of Cortana's memory and tasks. Only Macs you named with `/hub` do.
- The bot token stays in `~/.cortana/secrets.json` on each Mac that may run the hub, readable only by your account. It is not passed to agents, but an agent running as you could open the file.

## Clean up

Worktrees stay in `~/.cortana/worktrees` so you can continue a task, and files you sent stay in `~/.cortana/attachments`. Remove one you no longer need from inside its project. The branch is kept.

```bash
git worktree remove ~/.cortana/worktrees/PROJECT/TASK_ID
```

## Develop

```bash
npm run typecheck
npm test
npm run check:agents
npm run check:cortana
npm run check:relay
npm run check:handover
```

`npm test` fakes Discord and the agent. `check:agents` gives all four real agents the same task and uses a little of each plan. Add model names after `--` to check only those. `check:cortana` gives the real Cortana 24 requests and checks what it chooses, without starting anything. Run it after changing `src/hub/instructions.ts`. `check:relay` tries questions, files, reviews and pull requests with the real agents, and stand-ins for Discord and GitHub. `check:handover` freezes and cuts off two hubs at random and checks that an outdated one never acts. Run it after changing `src/hub/lease.ts` or `src/hub/keeper.ts`.
