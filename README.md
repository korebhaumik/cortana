# Cortana

Tell a private Discord bot what you want, and it hands the work to the right coding agent on one of your Macs. Each task runs in its own git worktree, on its own branch.

**Works today:** Claude Code, Codex, Antigravity and OpenCode, on one or more Macs, through plain messages or slash commands. Finished branches stay on the Mac that made them; nothing is pushed.

## Set up

You need Node 24 and at least one of the four agents installed and signed in. `/agents` shows which are ready.

**1. Create the bot** in the [Discord Developer Portal](https://discord.com/developers/applications)
1. Create an application. On its **Bot** page, turn on **Message Content Intent** and turn off **Public Bot**.
2. Reset the token and keep the page open. You paste it in step 3.
3. Invite it to a private server by opening this link with your application ID in it. It can read and send messages and create threads, nothing more.
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=309237713920`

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

## Add another Mac

One Mac runs the hub. The others only run `worker`, and connect to it over Tailscale, so nothing is open to the internet. All of them need the same version of Cortana.

1. On the new Mac, install Node 24, turn on Tailscale, sign in to the agents you want, copy this folder there and run `npm install`.
2. Run `npm run cortana -- init`, then add its projects as in step 4 above. Use the same project names on each Mac.
3. In Discord, `/hosts add` gives you a command with a one-time code. Run it on the new Mac within 10 minutes.
4. Press **Confirm** in Discord, then run `npm run cortana -- worker` on the new Mac.

If the hub's Mac has its firewall on, allow incoming connections for Node.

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

Sonnet and OpenCode run only when you name them. A reviewing agent is told not to change anything, but nothing enforces that yet.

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
| `/agents` | Shows which agents are installed and signed in |
| `/stop [task]` | Stops a task, or removes it from the queue. Inside its thread, no ID is needed. |

Reply in a task's thread to talk to its agent. If it has finished, it continues on the same branch. If it is still working, Claude Code and Codex get the message right away, and the other two get it when their turn ends.

**Which Mac?** The one you name. Otherwise it must be connected, have the project and have the agent signed in. Among those, Cortana takes the project's usual Mac, then a desktop before a laptop, then the least busy. A laptop on battery only gets tasks that name it, unless `workOnBattery` is `true` in its `config.json`.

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
- Cortana's own session has no shell or file tools on Claude models. On `sol` it can't change files, but it could read files outside its folder, and it may have other tools you added to Codex.
- Only projects you added can be used, and each Mac checks that itself.
- Each Mac has its own key. The hub keeps only a hash of it.
- Tasks stop after 60 minutes, and one runs at a time while the rest queue. Change `taskMinutes` and `maxTasks` in `~/.cortana/config.json`.
- The bot token stays in `~/.cortana/secrets.json`, readable only by your account. It is not passed to agents, but an agent running as you could open the file.

## Clean up

Worktrees stay in `~/.cortana/worktrees` so you can continue a task. Remove one you no longer need from inside its project. The branch is kept.

```bash
git worktree remove ~/.cortana/worktrees/PROJECT/TASK_ID
```

## Develop

```bash
npm run typecheck
npm test
npm run check:agents
npm run check:cortana
```

`npm test` fakes Discord and the agent. `check:agents` gives all four real agents the same task and uses a little of each plan. Add model names after `--` to check only those. `check:cortana` gives the real Cortana 24 requests and checks what it chooses, without starting anything. Run it after changing `src/hub/instructions.ts`.
