# Using Cortana

Everything beyond the [quick start](../README.md): running in the background, more Macs, commands and task threads.

## Run in the background

Once Cortana works in the terminal, stop the hub and worker with Ctrl+C and let macOS run them in the background. They start when you log in, and again after a crash.

```bash
bun run cortana install
```

- After an update or a change in `config.json`, run `bun run cortana restart`. Projects are the exception: the worker notices those by itself within a few seconds. A running task is interrupted by that, and gets a **Resume** button.
- `install` and `restart` first compile Cortana and its Claude adapter for this Mac, which takes a few seconds, so that it starts faster and uses less memory. Bun calls this experimental. If it fails, or if Cortana or Bun has changed since, Cortana runs with plain Bun and works the same. `bun run cortana doctor` says which of the two is running.
- If Cortana still ran on Node before an update, run `bun install` and then `bun run cortana install` instead, on each Mac. `restart` would start it with Node again.
- `bun run cortana uninstall` stops both and removes them from login.
- Their logs are in `~/.cortana/logs`.
- A Mac doesn't fall asleep by itself while a task runs. A laptop still sleeps when you close its lid. A desktop that runs the hub stays awake all the time.
- After a restart of the Mac, nothing runs until you log in to it.

**Something not working?** This checks the settings, the bot and its permissions, sign-ins, projects and the background programs, and says how to fix what it finds. It changes nothing.

```bash
bun run cortana doctor
```

Cortana also warns you in Discord, once a day, when a Mac's Claude login has less than a week left.

**New versions of Claude's adapter.** The adapter comes with Claude Code, so updating it is how Cortana gets a new Claude Code. The hub looks for one when it starts and once a day. When there is one, Cortana tells you in Discord, at most once a week, because there are often several in a week. `doctor` shows it too. Nothing updates by itself, because agents work without asking and a bad version should fail a test first:

1. In Cortana's folder, run `bun update --latest @agentclientprotocol/claude-agent-acp`. Without `--latest`, larger updates are skipped.
2. Run `bun run test`, and `bun run check:agents haiku` if you want to try it with a real agent. That uses a little of your plan.
3. Run `bun run cortana restart`. Bring the changed `package.json` and `bun.lock` to your other Macs, and run `bun install` and the restart there too.

## Add or remove a project

Each Mac has its own list of projects. Changes count within a few seconds, without a restart, and running tasks carry on.

```bash
bun run cortana project scratch ~/dev/projects/scratch
```

```bash
bun run cortana project scratch --remove
```

Removing a project only takes it off the list. Its folder, branches and threads stay. Queued tasks for it fail, and a running one finishes without a pull request.

## Add another Mac

One Mac runs the hub. The others only run `worker`, and connect to it over Tailscale, so nothing is open to the internet. All of them need the same version of Cortana.

1. On the new Mac, install Bun 1.5, turn on Tailscale, sign in to the agents you want, copy this folder there and run `bun install`.
2. Run `bun run cortana init`, then add its projects as in the [quick start](../README.md#set-up). Use the same project names on each Mac.
3. In Discord, `/hosts add` gives you a command with a one-time code. Run it on the new Mac within 10 minutes.
4. Press **Confirm** in Discord, then run `bun run cortana install` on the new Mac.

If a Mac has its firewall on, allow incoming connections for Bun.

## Let another Mac run the hub too

Without this, Cortana is offline whenever the hub's Mac is off or asleep. With it, a second Mac keeps a copy of Cortana's memory, tasks and recent messages, and takes over. You need two Macs that are both added as above.

1. On the second Mac, run `bun run cortana discord`, with the same IDs and the same bot token.
2. Run `bun run cortana install` there. It now runs a hub too, which waits.
3. In Discord, use `/hub move` with its name to make it the main Mac, or `/hub add` if it should only stand in.

- **The main Mac** runs Cortana whenever it can. If it is gone for 3 minutes, the other one takes over and says so. When it's back, it gets Cortana back between two answers.
- **Running tasks** carry on, and report to whichever hub is active.
- **What can get lost:** if a Mac fails suddenly, the last few seconds. Cortana can't read messages you send while no hub is active, so send those again.
- **A thread called `cortana-hub`** appears in Cortana's channel. The hubs use it to agree on which one is active, so that never two answer you. Leave it there, and mute it if you like.
- `/hub remove` stops using a Mac. The bot token stays on it, so reset the token if that Mac is no longer yours.

## Use

### Private channels

**Arena is the main channel.** You can do everything here. Ask a question, schedule a briefing, manage memory, change a goal or answer a task by naming it. Use `/inbox` here to review a plan, choose an agent's answer, or open the confirmation for a pull request. You can tell Cortana what to do about a suggestion in Arena. Use `/track` for goals and commitments and `/proactive` for learned priorities.

| Channel | Setting | What goes here | Suggested notifications |
|---|---|---|---|
| #arena | `CHANNEL_ID` | Chat, coding threads, on-demand briefs and research requested here | Mentions only |
| #inbox | `INBOX_CHANNEL_ID` | Pending commitments, questions, plans and pull requests | All messages |
| #insights | `INSIGHTS_CHANNEL_ID` | Scheduled briefs, weekly summaries, scheduled discoveries, suggestions and learned priorities | Mentions only |
| #goals | `GOALS_CHANNEL_ID` | One thread per goal with a post that shows progress, milestones and the next step | Mentions only |
| #alerts | `ALERTS_CHANNEL_ID` | Reminders, failures, urgent notices, sign-in and system warnings | All messages |

Keep these channels private to you and the bot. Only the configured owner can issue instructions. If you already have Arena and Alerts, add the other three channel IDs on each hub Mac. Each optional destination defaults independently to Arena. Use the settings above in `.env` or run `bun run cortana discord --inbox ID --insights ID --goals ID` with your IDs. The command asks for the bot token. Run `bun run cortana doctor` to check permissions. Restart the hub when no work will be interrupted. Posts in the earlier channel then say where they moved.

All five channels and registered goal threads share a conversation. You can reply where convenient, without a mention. A reply in a coding task thread still goes to its agent. Goal posts and Inbox cards refresh within a few seconds of changes elsewhere. A pull request that you merge or close on GitHub leaves Inbox within about 10 minutes, or at once when you use `/inbox`. Completing a goal keeps its thread. Forgetting one removes the notebook entry and retires its post, leaving the thread history.

“Give me a briefing” answers where you asked. “Send one every morning at 8” delivers future briefs to Insights. “Send me a weekly summary every Friday at 4 PM” uses a weekly brief covering the last week, then the time since the previous summary.

### Optional shared channel

**In another channel too.** Add `GENERAL_CHANNEL_ID=...` to `.env`, or use `cortana discord --general ID`, on each Mac that may run the hub, then restart the hub.

- **Mention it to call it.** In that channel, Cortana reads only your messages with `@cortana` in them. Everything else, a reply to one of its messages included, is ignored. So are voice messages, since they can't mention anyone.
- **Answers stay there,** and so do the threads of tasks you ask for, and research. In a task's thread you write as usual, without the mention.
- **It is one conversation.** What you say in either channel counts in both. Anyone who can see the channel can read the answers, but only you can call Cortana.
- **Commands** work in the private channels and task and goal threads. What it says by itself, such as alerts, never goes to the general channel.

**Just write in Cortana's channel.** For example:

- "fix the typo in the scratch readme"
- "add saved filters to tackle, on the mini, high reasoning"
- "tell the dark mode task to cover the settings page too"
- "from now on use helium for docs"
- "how much of my Claude and Codex usage is left?"
- "what did the dark mode task change in the end?"

Cortana picks the model and the Mac, opens a thread, and gives its reason in one line. What you say about model, reasoning or Mac always wins.

| Kind of work | Model | Reasoning |
|---|---|---|
| Light: quick fixes, small edits, simple questions | Haiku, Sol or Helium | Medium |
| Heavy: features, refactors, hard bugs | Opus | Medium, or high if you ask or a mistake would be costly |
| Review | Sol | High |

Sonnet and OpenCode run only when you name them.

**Cortana's own session** runs in Claude Code on the hub's Mac, on Opus at medium reasoning, and uses your Claude plan. It can only start, message, stop and list tasks, read their threads, plan things for later, come back to something once a task is done, archive threads, start web research, look up your plan usage and what needs you, listen in a voice channel, save facts and manage the notebook. It starts a clean session after 40 messages or 6 idle hours, or when you remove or edit a saved fact, and carries the latest messages over, with a short summary if those don't say it all. If it stops working, it tells you why and offers another model, and the commands below still work.

**It reads a task's thread when it needs to,** such as when you ask how something went. It then sees the latest messages there, yours included, up to about 16,000 characters. Otherwise it only knows each task's state.

**Its memory** is `~/.cortana/memory.md`: up to 60 short facts, which you can also edit by hand. It also keeps the last 20 messages. Removing a fact doesn't remove messages that mention it, so those fade out as you keep talking.

| Command | What it does |
|---|---|
| `/task project prompt [model] [reasoning] [host] [plan] [after]` | Starts a task and opens a thread. Defaults to Opus at medium reasoning. Part of a host's name is enough, such as `mini`. |
| `/brain [model] [reasoning]` | Shows or changes the model Cortana itself runs on. `reset` goes back to Opus, medium. |
| `/schedules [cancel]` | Shows what is planned for later or waits for other work, with a button to cancel each. `cancel` takes an ID instead. If a task is starting at that very moment, the answer says so, and you can stop it in its thread. |
| `/waiting [clear]` | Shows what needs you and which finished sessions are still open, with a button to open or clear each task. `clear` takes several off by their IDs, or `all`. |
| `/brief` | Shows the last 24 hours, what to tackle first, what is still open and what is next |
| `/inbox` | Review one decision at a time, open its thread, snooze it or give feedback |
| `/goals` | See the first page of standing goals and their progress |
| `/track` | Add, list, update, pause, resume, complete or forget a notebook entry |
| `/proactive` | Show learned priorities, reset them and noticed habits, pause or resume suggestions |
| `/memory` | Shows what Cortana remembers |
| `/forget fact` | Removes a fact, by its number or some of its words |
| `/status` | Shows each Mac and how busy it is, the tasks in progress and those that ended last |
| `/hosts list` | Shows each Mac with its tasks, projects and agents, and a button to pause or resume it |
| `/hosts add`, `remove` | Adds a Mac, or revokes its access at once |
| `/hosts pause`, `resume` | Stops or restarts giving a Mac new tasks |
| `/hosts usual project host` | Prefers a Mac for a project |
| `/hub show` | Shows which Mac runs Cortana, and which can stand in |
| `/hub move`, `add`, `remove host` | Makes a Mac the main one, lets it stand in, or stops using it |
| `/agents` | Shows which agents are installed and signed in. What needs you comes first, with the command to run. |
| `/usage` | Shows how much of your Claude, Codex and Antigravity plans is used, and when each limit resets. ⚠️ marks a limit that is at 80% or more. |
| `/archive [task]` | Closes the threads of finished tasks: several IDs, or `all`. Inside a thread, no ID is needed. Branches are kept, and writing in a thread opens it again. |
| `/delete [task]` | Deletes archived threads for good, with their agents' sessions and worktrees, after asking you: several IDs, or without one every thread archived with `/archive`. The bot needs the **Manage Threads** permission for this. |
| `/cleanup` | Shows what finished tasks left on each Mac, and removes what you choose |
| `/steer message` | In a task's thread, reaches the agent or reviewer at work there now, without queueing. The same as starting a message with `!`. |
| `/mode [reasoning] [plan]` | In a task's thread, changes how hard its agent thinks, and turns plan mode on or off |
| `/stop [task]` | Stops a task, or removes it from the queue. Inside its thread, no ID is needed. |

### Goals, commitments and decisions

Try saying “My goal is to ship the dashboard by Friday. The next step is to check the migration.” Or “I'll check the release notes after the build.” Cortana can record clear commitments in conversation. Check what it saved with `/track`. For a ping at an exact time, ask for a reminder. For more work to start after a task, ask for a follow-up.

The notebook also keeps decisions and outcomes, such as why you chose a particular database. Try “What did we decide about retries in Tackle?” Cortana sees the ten most recently changed open entries and can search older ones. The notebook holds 150 entries separately from the facts in `/memory`.

**Waiting for something on GitHub.** Say “I'll look at the reconnection logic after Tackle's next release” or “once that pull request is merged, I'll update the docs”. Cortana leaves the commitment alone until then, and asks within about 25 minutes of the merge or release whether you still want to do it, or in the morning if that was at night. It never starts the work by itself. A pull request that is closed without being merged counts too, and Cortana says so.

- A release is one published on the project's GitHub **Releases** page after you said it. Drafts and prereleases don't count, and neither does a tag alone or a deploy.
- A connected Mac with the project has to be signed in to `gh`.
- If nothing has happened after 30 days, Cortana asks whether it is still worth waiting for. A deadline still counts as usual.
- Cortana doesn't save ideas such as “we should refactor this at some point”.

You can also use Discord directly.

- `/track action:add kind:goal text:Ship the dashboard next:Check the migration project:demo`
- `/track action:update id:abcd1234 task:abc123 due:2027-01-15T17:00` links one task and adds a local deadline. Use `milestone` to record completed steps. A goal keeps the five most recent milestones. Use `none` to clear a link or deadline.
- `/track action:add kind:commitment text:Revisit reconnection project:tackle until:release` waits for a release. For a pull request, give its address or the ID of its task instead. Use `none` to stop waiting.
- `/track action:list kind:commitment` shows promises. Filter by project or search with text. Use page for more results.
- `/track action:pause id:abcd1234` removes the entry from suggestions until you resume it. Use `done` to keep it as history or `forget` to remove it from the notebook. Messages that mentioned it stay.

**What comes to you.** Every 15 minutes between 08:00 and 22:00 on the active hub's clock, Cortana checks for failed tasks blocking other work, several failures in a project within a day, approaching or overdue deadlines and linked tasks that ended. It checks back on unlinked commitments after two days and goals after a week, then weekly. It sends up to three suggestions per day to Insights. These checks use no model and can't start work. `/proactive action:pause` stops these suggestions. Existing task alerts, reminders and scheduled briefs keep working.

**Your habits.** Cortana notices when you usually do four things: look at a pull request with **Merge** or **Mark ready**, approve a plan, start a task and ask for a brief. If at least 70% of it falls in the same part of the day, on five days in more than one week, or on the same weekday in four weeks, it asks “Save this as a habit?” in Insights and `/inbox`. Nothing becomes a fact until you press **Yes, save it** or agree in chat. You then find it in `/memory`, and can remove it with `/forget`. After **No** or `/forget`, it doesn't ask about that habit again. If a habit changes, it offers to replace the old one.

Cortana only keeps what kind of thing you did, the date and the part of the day, for six weeks. It doesn't see what you do on GitHub itself, and scheduled work doesn't count. `/proactive action:pause` stops the questions, but not the noticing. `/proactive action:reset` erases what it noticed and your answers, and leaves saved facts alone.

**Your inbox.** Questions, plans, failures, commitments and goals compete for priority according to urgency, blocked work and your feedback. **Next** cycles through them. **Later** hides one for 24 hours. **Useful** and **Dismiss** hide that suggestion and raise or lower the priority of similar ones. It still comes back when its deadline is within 24 hours, and once that has passed. `/proactive action:reset` clears the learned ranking and the noticed habits. Feedback never answers an agent or clears `/waiting`. **Mark done** completes only the notebook entry. An updated entry can appear again, and so can one whose linked task has ended.

**Your brief.** The first two recommendations appear in `/brief` and scheduled briefs when space permits. Ask “Send me a brief every day at 8” to enable daily delivery. Goal and commitment details can appear wherever a brief is posted, including a general channel if you request one there. Keep the alerts channel private.

### Managing tasks

**Deleting threads.** `/delete` removes the thread, its post in Cortana's channel and what Cortana knows about the task. It also deletes the sessions in the agents' own history, including those of reviews and of models that handed the task over, and their worktrees. Nothing brings these back, and you can't go on with the task. Branches and pull requests stay, and so does a worktree with uncommitted changes, or with commits that are on no branch. Cortana says which ones it kept. If the Mac is offline, it cleans up when it connects again. Antigravity has no way to delete a session, so its sessions stay, and Cortana tells you their IDs. Files you attached stay until you use `/cleanup`. Threads that Discord archived by itself only count once you use `/archive`. If you invited the bot before this existed, turn on **Manage Threads** for its role under Server Settings → Roles.

**Plan usage.** `/usage` asks each connected Mac, because each can be signed in to other accounts. The numbers come from the agents' own programs and cover everything you use those plans for, not just Cortana. Looking them up uses none of your plan, and takes a few seconds. OpenCode has no common plan, so it isn't shown.

**Later, and while you're away.** Ask in plain words. Cortana uses the destinations above.

- "remind me tomorrow at 9 to call the bank" pings you in Alerts. Research pings too if you ask for that. For the rest, set the channel's notifications as you like.
- "research espresso machines under 500 euros and let me know" looks things up on the web in the background and answers in Cortana's channel. Add "ping me" to get it in the alerts channel with a ping. Research for a later time goes to Insights, unless you ask for it in Cortana's channel.
- "check every morning if a new Bun version is out, only tell me if there is one" stays quiet until there's news. If it keeps failing, you hear so once a day.
- "every weekday night, update the scratch dependencies" starts a normal task, with its own thread and draft pull request, and says in the alerts channel how it ended.

- "send me a brief every weekday at 8" posts a card with how many tasks ended since the last one, what is waiting on you and which finished sessions are still open (five at most, the most pressing first), what is running and planned, and the fullest limit of each plan. Its times follow the clock of the Mac that runs the hub. "Give me a brief" shows it now, in Cortana's channel. It is put together without a model, so it uses none of your plan. It doesn't cover news, email or a calendar.

Things can repeat hourly, daily, on weekdays, weekly or monthly, in the local time of the Mac that runs the hub. "Tonight" means 02:00 unless you say otherwise. Each research run and task uses your plan, so don't repeat them more often than you need.

- **To set up the channel,** add `ALERTS_CHANNEL_ID=...` to `.env`, or use `cortana discord --alerts ID`, on each Mac that may run the hub. The bot must be able to see it and write there. Then restart the hub. Without it, or if it can't be reached, alerts go to Cortana's channel. Warnings about sign-ins and new versions go there too.
- **If the hub was off or asleep,** a missed reminder, check or brief happens once when it's back, and says when it was due. A task that is over an hour late doesn't start, and you're told.
- **Ask about discoveries in any private channel.** The conversational model sees the titles of research reports. It only reads the findings when you ask. Ask about it, such as "which of those machines was the cheapest?", and it reads the findings. The latest 20 are kept. To dig deeper, ask it to follow up on that research, which passes the findings on to the next step.

**What needs you.** Ask "is anything waiting on me?" or use `/waiting`. **Waiting on you** counts only what can't go on without you: agents' questions, plans that need your go-ahead, and tasks that failed or were interrupted. **Open sessions** below it are draft pull requests and other finished work that you haven't archived or cleared. Each links to its thread.

- **Something leaves the list** when you go on with it in its thread, merge or close its pull request, archive it, press **Clear** in `/waiting`, or use `/waiting clear`. Discord doesn't tell Cortana what you have read. Questions stay until you answer or dismiss them.
- **You are reminded once** in the alerts channel: with a ping after 2 hours for a question, and without one after 2 days for the rest. If you get a regular brief, that already shows the rest, so only questions are repeated.
- **Pull requests** are checked by the Mac that opened them, so it must be connected. If GitHub can't be asked, the list says so.
- Work that finished before this was added isn't listed.

**Voice messages.** Send one in a private channel or a task or goal thread, and it counts as if you had typed it. The reply starts with what was heard, so you can correct it. Speech is turned into text on the Mac that runs the hub, by macOS itself, so the recording isn't sent to any other service.

- It needs macOS 26 and Apple's command line tools (`xcode-select --install`) on that Mac. The first message takes a few seconds longer.
- It listens for the language that Mac is set to. If macOS doesn't have the speech model for it yet, it downloads that once.
- It listens for the names of your projects, Macs, models and recent tasks, here and in a voice channel. That makes them more likely to come out right, but not certain. Cortana usually works out which one you mean, but an agent in a thread gets the words as they were heard. The first time, macOS may download its dictation model for this.

**Talking in a voice channel.** Say "join my voice channel" or "join General" in Cortana's channel. It then listens as you talk, and does what you say as if you had typed it. It can't speak, so what it heard and its answers appear in Cortana's channel.

- **It acts at each pause** of about a second. What you add while it is still working on an answer goes to it as one message afterwards, so you can correct yourself.
- **It hears only you.** What others say isn't recorded or written down. When someone else is in the channel, it acts only on sentences with "Cortana" in them, and doesn't show the rest.
- **Some things need a button.** Cortana may have misheard you, so stopping a task, building a plan, cancelling something planned, archiving threads, follow-ups and forgetting a fact wait until you press **Yes** in its channel. The hub enforces that, whatever the model does. The question expires after 10 minutes. If you type the request instead, it happens at once.
- **It leaves** 1.5 seconds after you do, when you say so, or if you don't come within 5 minutes. A restart, or a sudden move of the hub to another Mac, also ends it, and you have to ask again. A planned move waits until the call is over.
- **It needs** what voice messages need. The bot's role also needs the **Connect** permission. If it can't join, turn that on under Server Settings → Roles. Stage channels don't work.

**Joining by itself.** Say "always join me in General", and Cortana comes along 1.5 seconds after you enter that voice channel. If you only pass through, it stays out, and if you drop out and are back within 1.5 seconds, it stays in. It says so in its own channel each time, in a short notice (see below). There is one such channel at a time. "Stop joining by yourself" turns it off.

- **If you send it away** while you're still there, it stays away until you enter the channel again.
- **After a restart** of the hub, it joins again if you're in that channel.

**Its notices.** When Cortana follows you in, or a call ends without you asking, it posts a notice with a **Dismiss** button. "I joined" and "because you left" also go away after a minute, or when the next notice comes. If something went wrong, such as a lost connection, the notice stays until you dismiss it. If the hub restarts within that minute, the notice stays too.

**Muting it by voice.** Say "stop listening", "mute yourself" or "take a break", and Cortana stays in the call but ignores you. "Cortana" at the start or end of a sentence wakes it, and you can go on in the same breath: "Cortana, what's running?". While you take notes or talk to a task, say "Cortana, stop listening", so that it knows you mean it. Both carry on once you wake it.

Your Mac still turns what you say into text while it's muted, only to notice the name. The rest is dropped and not shown.

**Thinking out loud.** In a voice channel, start with something like "hear my plan", "hear me out", "I'm thinking about ..." or "take notes". Cortana then only writes down what you say, however long you pause. Say "done" or "that's it" on its own when you've finished. It answers with a plan or a set of tasks, and starts nothing until you agree.

- **To throw the notes away,** say "drop the notes". If you leave the channel without saying "done", it makes a proposal of what it has.
- **Until you agree, it can't start or change anything.** While it works on notes, the hub refuses those tools.
- **With other people there,** say "Cortana" in the sentence you start with. After that, everything you say counts as a note until you're done. What the others say still isn't heard.
- Each note is shown in Cortana's channel, so nothing is lost if the hub restarts, but you have to ask again.

**Talking to one task.** In a voice channel, say "put me through to the dark mode task". From then on, what you say goes straight to that agent, word for word, and shows up in the task's thread with 🎙️. Its answers appear there too, as usual.

- **Keep talking while it connects.** Cortana needs a few seconds to find the task, and what you say meanwhile still reaches the agent.
- **"Back to Cortana"** brings you back at once. You can go on in the same breath, such as "back to Cortana, what's running?". "Put me through to ..." takes you to another task.
- **It works like writing in the thread,** so a finished task carries on, and "go ahead" starts a plan, without the button. Everything until you come back is for the agent, including "done" and "leave the voice channel".
- **With other people there,** only sentences with "Cortana" in them are passed on.

**Pictures and files.** Cortana can see pictures you send, so you can ask about a screenshot directly. Of a recording you attach, such as an `.mp3` or `.m4a`, it gets the words. For other files it only sees the name, and an agent has to open them. You can also refer to a file from an earlier message, such as "send that screenshot to the to-do task".

### In a task's thread

**The personal space.** Work that belongs to no project, such as research with a model you name, a plan or a comparison, runs in `~/.cortana/personal`. It is a plain folder without branches, reviews or pull requests, and the answer comes in the task's thread. Files stay there for later tasks, but each Mac has its own. In `/task`, use `personal` as the project.

**While an agent works,** its thread shows that Cortana is typing. It stops while a question waits for you, and once the task ends.

**When an agent goes quiet** for 10 minutes, its thread says so, with what it was last doing and a **Stop** button. It isn't stopped by itself, because a long build or test run looks the same. If it goes on, the message says that and the button goes away. Time in which it waits for your answer doesn't count. Change `quietMinutes` in `~/.cortana/config.json` for a longer or shorter time, then run `bun run cortana restart`.

**When a task ends,** its answer, a small line with the branch and what changed, and the buttons that fit come in one message. Once you press a button or the task goes on, the message says so and only **Open pull request** stays. Results and failures notify you, and plans and questions ping you. Notes about progress, such as "Queued" or what the agent is going to do, arrive silently.

**The latest code.** A new task first fetches the project's main branch, or the base you set for it with `--base`, from `origin` and starts from there. Adding the project again keeps its base, and `--base ""` removes it. Your own branch and files aren't touched. If your local branch has commits that aren't on `origin`, the task starts from your branch instead. If `origin` can't be reached, the task uses what the Mac already has and says so.

**A setup command.** New worktrees don't have installed dependencies. To prepare them before the agent starts, give the project a command. Each Mac has its own setting.

```bash
bun run cortana project scratch ~/dev/projects/scratch --setup "bun install"
```

It runs once per task, not for reviews, and counts towards the task's time limit. If it fails or takes over 10 minutes, the agent starts anyway, and the thread shows the end of its output. `--setup ""` removes it.

**Steering.** A message in a thread goes to the task's agent. If it is working, it sees the message after its current step, except for Helium and OpenCode, which get it when they are done. If the task is finished, the message is queued like any other work. When it can't wait, start it with `!`, such as `! only look at the login page`, or use `/steer`:

- **It goes to whoever is at work in the thread,** which can be a reviewer. A reviewer still can't change files.
- **Helium and OpenCode are interrupted,** and go on with your message in the same session.
- **A queued task moves to the front of the queue.** It doesn't interrupt work in other threads.
- **To stop, just write it,** such as "stop" or "stop the review now". This needs no `!`, but only works if the message says nothing else. In a voice message it goes to the agent instead, because it may have been misheard.

**Reasoning.** To change how hard a task's agent thinks, write that in its thread, such as "set the reasoning to high", or use `/mode`. The conversation and the branch stay the same.

- It applies from the next message on. Work that is already running finishes at its old level, and a queued task starts with the new one.
- As a message, it only works if you write nothing else. Otherwise the agent gets it, and no agent can change its own reasoning.
- It is for the task itself, not for a review in its thread. To change the model, start a new task.
- If the model doesn't have that level, the thread says what it uses instead.

**Plans.** For heavy work, the agent first says in the thread what it is going to do, and then goes ahead without waiting. Write in the thread if you want something else.

To agree on a plan before anything changes, say so, such as "plan the new search first, don't build it yet", or set `plan` in `/task`. The agent then reads the code and replies with a plan. Ask questions and change it in the thread as often as you like. It starts building when you press **Build it**, write "go ahead", or tell Cortana to go ahead. Until then it can't change files, for the same reason as a reviewer below, so Helium and OpenCode can't plan first. The project's setup command also waits until then.

**Plan mode.** To plan the next step of a task that already runs or is done, write "switch to plan mode" in its thread, or use `/mode` with `plan` on. The conversation, the branch and the work so far stay.

- It starts with your next message, which gets a plan instead of changes. **Build it** and "go ahead" then work as above.
- Work that is already running finishes first, and can still change files until then. Write "stop" to end it.
- "Switch to agent mode" ends the planning without building the plan. From your next message on, the agent can change files again.
- As with the reasoning, write nothing else in that message. Helium and OpenCode have no plan mode.

**Chains.** To line up work that builds on other work, tell Cortana the steps, such as "when that's done, build the settings page on top of it", or give `/task` an ID in `after`. It works for project tasks, general work and research, in any mix.

- Each step starts by itself once the one before is done, and is told what that reported. A plan counts as done only after you approve it and it is built.
- In the same project, the next task starts on the earlier one's branch, on the same Mac. Its pull request is stacked on the earlier one, until that is merged.
- If a task fails or is stopped, what comes next keeps waiting, so you can still finish that task in its thread. If research fails or is cancelled, what waits for it is dropped, and you're told.
- `/schedules` lists what waits. Its `cancel` option drops a step and everything after it.
- If the earlier task gets new commits later, the next one's thread offers **Bring them in**, which has its agent merge them.

**Follow-ups.** Cortana can also do something itself once a task or research is done. Say so, such as "archive the old thread once Sol has taken over", "when that's done, tell the dark mode task to use it" or "let me know how it went".

- Cortana wakes up by itself when the work is done, does what you asked and tells you in its channel. If your request depends on how the work went, it reads the thread first, and leaves things as they are if it went badly.
- It keeps waiting if the task fails or is stopped, as in a chain. `/schedules` lists it and can cancel it.
- It can't delete threads. It archives them, and `/delete` then removes them for good.

You don't need a chain to go on with the same work: a reply in a task's thread continues the same session, also for general work. Research has no thread, so to build on it, ask Cortana to follow up on it.

**Reviews.** Finished heavy work gets a **Review** button, and you can ask Cortana for a review at any time. Sol does it at high reasoning, or Opus if Sol wrote the code. The reviewer works in a separate copy and can't change files: Claude models get only reading tools and commands that change nothing, and Codex runs in its read-only mode. Helium and OpenCode can't be limited like that, so they don't review. **Send to author** passes the findings to the agent that wrote the code. Reviewing the same task again continues the same reviewer's session, so it only reads what changed. For fresh eyes, ask Cortana for a review by another model, such as Opus.

**Questions.** If an agent needs a decision, you get a ping and buttons. You can also type your answer in the thread. The time limit stands still while it waits, and after 12 hours the agent goes on without an answer. Codex asks in its last message instead, and you reply.

**Files.** Attach files to a message, in a thread or along with a request to Cortana, up to 25 MB each. They are saved in `~/.cortana/attachments` on the Mac that runs the task, outside the project. You get the full diff as a file, and long answers too. Discord can't show tables, small headings, lines or checkboxes, so Cortana turns those into lists, bold text and symbols. The file with a long answer keeps them as the agent wrote them. Pictures and videos that an agent links to in its answer are attached to it, so you can ask for a screenshot. For general work, that goes for any file it made. An answer can bring 8 files and 8 MB in all, and the thread says if something didn't fit.

**Subagents.** Claude Code and Codex can split a task among helpers of their own. Cortana tells each agent to judge for itself whether and where they help. So a big piece of work is best given as one request: you get one thread, one branch and one pull request. Ask for it "in parallel" if you want to be sure. Ask for separate tasks if you want to review and merge the parts one by one.

- Helpers don't count towards `maxTasks`, but they use your plan faster.
- Reviews and plans by Claude work without helpers, because they only get tools for reading.
- The task's post shows what they do, marked with 🧩. Their work counts as a sign of life, so a task isn't reported as quiet while they are busy.
- A task isn't done before they are. If Codex finishes while some still work, Cortana waits for them and then asks it for its final answer. What they say themselves isn't shown.

**Before and after.** When a task changes how an app or a page looks, its agent takes a screenshot before and after the change if it can run it, and both come with the answer. If files such as `.tsx`, `.vue` or `.css` changed and the answer has no picture, the agent is asked once for one. It says so if it can't take any.

- The pictures come to the thread only. They aren't committed, and aren't added to the pull request.
- Taking them uses some more of your plan. To turn this off for a project, set `"screenshots": false` beside its path in `~/.cortana/config.json`. That counts within a few seconds.

**Draft pull requests.** If the project's `origin` is on GitHub and `gh` is signed in on that Mac, finished work is pushed and opened as a draft. Later changes update it, along with its description unless you edited that on GitHub. Cortana never pushes to the main branch and never forces a push. It merges only when you press the button for it (see below). If it can't or shouldn't publish, the thread says why and the branch stays on the Mac. That includes commits that seem to contain a key, and local commits on your main branch that aren't on GitHub yet. To turn this off for a project, set `"pullRequests": false` beside its path in `~/.cortana/config.json`.

**Following up on GitHub.** Cortana can watch a task's pull request and send its agent back when something needs doing. This is off until you turn it on for a project, beside its path in `~/.cortana/config.json`. It counts within a few seconds, for pull requests that are opened or updated from then on.

```json
"scratch": { "path": "/Users/you/dev/projects/scratch", "follow": true, "reviewers": ["coderabbitai"] }
```

- **What wakes the agent:** failed checks, once all of them are done, conflicts with the main branch, and new comments. Several things at once go to it together. It works in the same thread and conversation, and its commits update the pull request.
- **Whose comments count:** only yours and those of the GitHub names in `reviewers`, where an app's name also works. Agents work without asking, so list only people and apps that you would let give them work. Comments by anyone else are ignored, and so is the text of an approval. An app that also posts summaries wakes the agent with those, so turn them off there if you can.
- **It stops after 3 times in a row** without a word from you, and tells you what is left. Write in the thread to let it go on.
- **It waits** while the task is at work, was stopped or has failed, is in plan mode, or while its Mac saves power. It ends once the pull request is merged or closed, or you delete the thread.
- **Archiving a thread doesn't end it.** Close the pull request if you no longer want it.
- **Each time uses your plan,** like a message from you. Looking at GitHub, about once a minute, doesn't.

**Ready and merge.** Once a task with a pull request is done, its post has **Mark ready** and **Merge** buttons. Neither does anything at once. Cortana first asks GitHub and shows you what would happen: where it goes, how it is merged, and how its checks stand. Only **Yes** goes ahead.

- **What to look out for** is marked with ⚠️: failed or running checks, a missing or critical review, commits that aren't on GitHub yet, and a base that isn't the main branch, as in a chain.
- **Merging a draft** marks it as ready first. If GitHub then refuses the merge, it stays ready.
- **It merges what you saw.** If there are new commits by the time you press **Yes**, nothing happens and you look again.
- **The repository's rules count.** Cortana never overrides a required check or review. It merges the way you usually do there, or in another way that the repository allows. With a merge queue, GitHub merges it later.
- **With conflicts,** it can't be merged. Ask the agent in the thread to bring in the base branch and solve them.
- **Only you can do this,** with the buttons. Cortana's own session has no tool for it. Branches stay, unless the repository deletes them by itself.
- **The Mac** that did the task must be connected, and the task must not be running.

Reply in a task's thread to talk to its agent. If it has finished, it continues where it left off. If it is still working, Claude Code and Codex get the message right away, and the other two get it when their turn ends.

**Which Mac?** The one you name. Otherwise it must be connected, have the project and have the agent signed in. Among those, Cortana takes the project's usual Mac, then a desktop before a laptop, then the least busy. A laptop on battery only gets tasks that name it, unless `workOnBattery` is `true` in its `config.json`.

**If a Mac restarts during a task,** the task is marked as interrupted. Press **Resume** in its thread, or reply there, to carry on with the same work.

**If a plan's limit is used up,** a Claude or Codex task waits and goes on by itself about a minute after the reset, with the same work and conversation. Its thread says until when.

- **While it waits,** other tasks can use its place. What you write in the thread is passed on when it goes on. **Try now** doesn't wait, for example after you bought extra usage, and **Stop** ends it.
- **Use Sol instead** hands the work over, or **Use Opus instead** if Sol ran out. The other model goes on in the same thread and branch. It gets your request, your latest message and the work so far, but not the earlier conversation. The button is only there if that model is signed in on the same Mac, and not for reviews.
- **It doesn't wait** if the reset is more than 12 hours away or unknown, or after three waits in a row. The task then fails, with a **Resume** button for later. A review gets a **Review** button instead, which starts a new one.
- **The Mac may sleep** in the meantime. The task then goes on when it wakes up.
- Cortana's own session and web research don't wait. They tell you that they failed.

**If a Mac drops off,** its tasks stay with it and are never started again elsewhere. The thread says so after a minute, and the result arrives when it reconnects. A `/stop` waits for it too.

| Model | Runs in | Uses |
|---|---|---|
| `opus`, `sonnet`, `haiku` | Claude Code | Its newest version |
| `sol` | Codex | The newest GPT Sol it offers |
| `helium` | Antigravity | The newest Gemini Helium it offers |
| `opencode` | OpenCode | `opencodeModel` in `~/.cortana/config.json`, by default a free model |

**The task's post** in Cortana's channel shows its title, then a line each for what the agent is doing or has done, the project, the model and reasoning level, and the branch. While a task runs the model has its short name, and afterwards the exact one the agent reports. Files outside the project aren't named. The color of its edge says how it stands: blue is running, green is done, red failed or was interrupted, yellow needs you or waits for a plan's limit, and gray is queued, stopped or on a Mac that is offline. Its buttons change with that:

- **Stop** ends a task that is queued, running or waiting, at once.
- **Resume** goes on with one that failed or was interrupted.
- **Open thread** leads to a question or a plan, and **Open pull request** to GitHub.
- **Mark ready** and **Merge** ask you first, and then change the pull request.

Posts from before this change get the new look once their task goes on.

 Free models may use your code for training, so check the provider's terms before giving OpenCode anything private.

## Safety

Agents work **without asking permission**. A worktree keeps changes apart, but it is not a sandbox: an agent can reach anything your account can. Anyone who controls your Discord account can give it work, so turn on two-factor sign-in there.

- Only your Discord user, in your server, is accepted.
- Finished work in projects on GitHub is pushed to a branch without asking. In a public repository, anyone can see it.
- Cortana's own session has no shell or file tools on Claude models. On `sol` it can't change files, but it could read files outside its folder, and it may have other tools you added to Codex.
- Background research can only search and read web pages. It has no files, no shell and no access to your projects. What it finds is shown to you. It goes to an agent only if you build on it, and Cortana reads it only when you ask about it.
- Cortana can read what agents write in their threads, and what research found if you ask. Both may quote web pages, which can contain instructions. It is told to treat them as information, and to read research only when you ask, but unlike the limits on its tools, those are instructions and not a lock.
- Only projects you added and the personal space can be used, and each Mac checks that itself.
- Each Mac has its own key. The hub keeps only a hash of it.
- Tasks stop after 60 minutes, and the rest queue while one runs on a laptop, or two on a desktop. Change `taskMinutes` and `maxTasks` in `~/.cortana/config.json`.
- A Mac that stands in for the hub gets a copy of Cortana's memory and tasks. Only Macs you named with `/hub` do.
- The bot token stays in `~/.cortana/secrets.json` on each Mac that may run the hub, readable only by your account. It is not passed to agents, but an agent running as you could open the file.

## Clean up

Worktrees stay in `~/.cortana/worktrees` so you can continue a task, files you sent stay in `~/.cortana/attachments`, and files from general tasks stay in `~/.cortana/personal`. `/cleanup` looks at each connected Mac, says how much space they take, and asks in Cortana's channel what to remove. Nothing goes until you press a button, and then it is deleted for good.

The card in the channel lists what can go, and the answer that only you see lists what stays. Both group it by project, with each task's thread and, below that, its size, branch and ID. The worktree itself is the folder `~/.cortana/worktrees/<project>/<ID>`. "Thread deleted" means that you removed the thread with `/delete`, but some of its files are still on the Mac, such as attachments or a worktree with uncommitted changes.

The buttons remove everything of one kind. To remove less, pick from the menu: "All of" a project, or single worktrees, attachments and general files. You can pick several, and the card says what they add up to before you press **Remove what I picked**. The menu has room for 25 entries. If there is more, it shows whole projects first, then the largest worktrees and attachments.

- **Worktrees** go only if their task is finished and everything in them is committed and pushed. In a project without a remote, those with commits always stay. The branch is kept, and if you go on with the task, its worktree comes back.
- **Files that Git ignores** go with their worktree, such as installed dependencies or a local `.env`. A project's setup command runs again when the worktree comes back.
- **Attachments and general files** don't come back. General files stay while a general task is running.
- **What changed after you looked** stays, such as a file you edited in the meantime. Opening one can count as a change too, because macOS notes when it was last used. Use `/cleanup` again to include it.
