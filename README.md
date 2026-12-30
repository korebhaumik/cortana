# Cortana

Talk to a private Discord bot, and it hands the work to a coding agent on your Mac. Each task runs in its own git worktree, on its own branch.

**Works today:** Claude Code, Codex, Antigravity and OpenCode, on one Mac, through slash commands. Finished branches stay on this Mac; nothing is pushed.

## Set up

You need Node 24 and at least one of the four agents installed and signed in. `/agents` shows which are ready.

**1. Create the bot** in the [Discord Developer Portal](https://discord.com/developers/applications)
1. Create an application. On its **Bot** page, turn on **Message Content Intent** and turn off **Public Bot**.
2. Reset the token and keep the page open. You paste it in step 3.
3. Invite it to a private server by opening this link with your application ID in it. It can read and send messages and create threads, nothing more.
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=309237713920`

**2. Copy three IDs.** In Discord, turn on Developer Mode under Settings > Advanced. Then right-click your server, the channel for Cortana, and your own name, and choose **Copy ID** for each.

**3. Connect it.** The token is asked for separately and not shown.

```bash
npm install
npm run cortana -- init
npm run cortana -- discord --server SERVER_ID --channel CHANNEL_ID --owner YOUR_ID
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

## Use

| Command | What it does |
|---|---|
| `/task project prompt [model] [reasoning]` | Starts a task and opens a thread. Defaults to Opus at medium reasoning. |
| `/status` | Shows the worker and recent tasks |
| `/agents` | Shows which agents are installed and signed in |
| `/stop [task]` | Stops a task, or removes it from the queue. Inside its thread, no ID is needed. |

Reply in a task's thread to talk to its agent. If it has finished, it continues on the same branch. If it is still working, Claude Code and Codex get the message right away, and the other two get it when their turn ends.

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
- Only projects you added can be used.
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
```

`npm test` fakes Discord and the agent. `check:agents` gives all four real agents the same task and uses a little of each plan. Add model names after `--` to check only those.
