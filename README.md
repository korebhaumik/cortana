# Cortana

Tell a private Discord bot what you want, and it hands the work to the right coding agent on one of your Macs. Each task runs in its own git worktree, on its own branch.

<picture><img src="docs/media/cortana-demo.webp" alt="Animated demo: Cortana takes a request in Discord, hands it to a coding agent, asks a question and merges the result"></picture>

- **Agents:** Claude Code, Codex, Antigravity and OpenCode, through plain messages or slash commands.
- **Results:** reviews, an agent's questions, files, diffs and draft pull requests, all in the task's thread. Merge from Discord when you're happy with it.
- **While you're away:** reminders, web research and nightly tasks, with an alerts channel for what comes later.
- **Several Macs:** connected over Tailscale, and a second one can take over when the main one is off.

## Set up

You need [Bun](https://bun.com) 1.5 and at least one of the four agents installed and signed in.

1. **Create a bot** in the [Discord Developer Portal](https://discord.com/developers/applications). On its **Bot** page, turn on **Message Content Intent**, turn off **Public Bot**, and reset the token. You paste it in step 4.
2. **Invite it** to a private server, with your application ID in this link. It can read and send messages, create and delete threads, attach files and join voice channels, nothing more.
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=326418664448`
3. **Create `.env`** in this folder. To copy the IDs, turn on Developer Mode in Discord under Settings > Advanced, then right-click your server, Cortana's channel and your own name. Don't put the token here.

   ```
   SERVER_ID=...
   CHANNEL_ID=...
   USER_ID=...
   ```

   Use **#arena** for `CHANNEL_ID`. Optionally set `INBOX_CHANNEL_ID`, `INSIGHTS_CHANNEL_ID`, `GOALS_CHANNEL_ID` and `ALERTS_CHANNEL_ID` to separate private channels. Anything left out goes to Arena. See [channel routing](docs/guide.md#private-channels). A shared channel, if you use one, has its own `GENERAL_CHANNEL_ID` and requires a mention.

4. **Connect it,** and add a git repository that has at least one commit:

   ```bash
   bun install
   bun run cortana init
   bun run cortana discord
   bun run cortana project scratch ~/dev/projects/scratch
   ```

5. **Run both parts,** each in its own terminal:

   ```bash
   bun run cortana hub
   bun run cortana worker
   ```

6. **Keep it running.** Once that works, stop both and let macOS start them at login:

   ```bash
   bun run cortana install
   ```

If something doesn't work, `bun run cortana doctor` says what is wrong and how to fix it.

## Use

Write in Cortana's channel:

- "fix the typo in the scratch readme"
- "add saved filters to tackle, on the mini, high reasoning"
- "tell the dark mode task to cover the settings page too"
- "remind me tomorrow at 9 to call the bank"

You can also send a voice message, or say "join my voice channel" and talk. Cortana picks the model and the Mac, and opens a thread. Reply there to talk to the agent. The [guide](docs/guide.md) covers all commands, models, reviews and pull requests, and how to add more Macs.

## Safety

Agents work **without asking permission**, and a worktree is not a sandbox: an agent can reach anything your account can. Only your Discord user is accepted, so turn on two-factor sign-in there. Finished work in GitHub projects is pushed to a branch without asking, which anyone can see if the repository is public. [More on safety](docs/guide.md#safety)

## More

- [Guide](docs/guide.md): everything you can do with it
- [Architecture](ARCHITECTURE.md): how it works
- [AGENTS.md](AGENTS.md): how to develop it, for people and coding agents
- [License](LICENSE.md): MIT

## Disclaimer

This is an independent personal project. It is not affiliated with, endorsed by or sponsored by Microsoft. Cortana is a trademark of Microsoft.
