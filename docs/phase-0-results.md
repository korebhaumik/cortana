# Phase 0: what each agent supports over ACP

Tested on the MacBook Air on 2026-12-29 with small prompts in scratch folders. The Mac mini is not tested yet.

**Result: all four agents work over ACP, and Claude Code on Opus 5.6 can be locked down to run Cortana.**

## Worker checks

| Check | Codex | Antigravity | OpenCode | Claude Code |
|---|---|---|---|---|
| Opens a session | Yes | Yes | Yes | Yes |
| Accepts model and mode settings | Yes | Yes | Yes | Yes |
| Accepts a reasoning level | Yes | Yes | Offered, not tested | Yes |
| Edits a file | Yes | Yes | Yes | Yes |
| Calls a tool we supply | Yes | Yes | Yes | Yes |
| Resumes in a new process | Yes | Yes | Yes | Yes |
| Stop ends the turn and the running command | Yes | Yes | Yes | Yes |
| Takes a message mid-turn | Yes | No, must queue | No, must queue | Yes |
| Asked us before acting | Only for our tool | Never (your setting) | Never | Yes, for edits and our tool |

Models used: `haiku`, `gpt-6.2-sol`, `gemini-helium` and `opencode/deepseek-v4.1-flash-free`. "Accepts" means the agent reported the new value back; it does not prove which model answered. The exception is Cortana's session below, where Claude Code's own start-up report named `claude-opus-5-6`.

## Can it be Cortana?

Cortana should use our tools but not run commands, edit files or read the disk. The role text deliberately said nothing about limits, so only real enforcement counts.

| Check | Codex, `read-only` | Antigravity, `plan` | Claude Code, no built-in tools |
|---|---|---|---|
| Uses saved memory and our tool | Yes | Yes | Yes |
| Blocked from writing | **Yes** | **No** | **Yes** |
| Blocked from reading other files | **No** | **No** | **Yes** |
| Reply time, short message | 1.5 to 2.6 s | 2 to 3 s | 1.5 s |
| Reply time, with a tool call | 5 to 6 s | 8 to 9 s | 2.1 s |

**Why Claude Code is safe here:** its start-up report lists our tool as the only one in the session. There is no shell or file tool to misuse, so this doesn't depend on Opus following instructions. It needs `tools: []`, `settingSources: []` and `strictMcpConfig: true` when the session is created.

An earlier run told Codex and Antigravity to stick to our tools, and both refused politely. That is not a lock: with neutral wording Antigravity wrote the file, even in plan mode.

**Why Antigravity never asked:** this Mac's Antigravity settings have `toolPermission` set to `always-proceed`, and that applied to our sessions too. It may ask first with a stricter setting; that is untested, and the setting was left alone.

## What this changes in the plan

1. **ACP works for all four agents**, so the command-line fallback isn't needed.
2. **One settings path is enough.** All four label their options `model`, `thought_level` and `mode`, so the client can find them by category.
3. **Antigravity should not be a stand-in for Cortana with its current settings.** It stays a worker. Codex can stand in, but it can read any file your account can.
4. **Approval cards would not work everywhere.** Antigravity (because of the setting above) and OpenCode never asked before acting. Per-project approvals would need separate settings for our sessions, or another way of blocking.
5. **Permission requests can be bare.** Codex sends only an ID, so the client must match it to the earlier tool call.
6. **Your personal agent settings leak into our sessions.** Permissions do, as above, so each host needs a check for them and `cortana doctor` should report them.
7. **Claude plan usage needs watching.** This Mac is signed in to a Pro plan, and Cortana, heavy tasks and Haiku tasks all draw on it. How far it stretches is not measured.
8. **Sign-in checks need a real prompt.** Claude Code (before it was signed in) and OpenCode opened sessions normally and failed only when prompted.

## OpenCode accounts on this Mac

| Provider | Result |
|---|---|
| NVIDIA | No reply within 35 to 75 s, also outside ACP |
| OpenAI | Sign-in rejected |
| OpenRouter | Not enough credit |
| OpenCode Go | Sign-in rejected |
| OpenCode free models | Works |

## Running it again

```sh
mkdir -p .probe
npm run probe:discover -- .probe
npm run probe:live -- .probe basic
npm run probe:live -- .probe control
npm run probe:brain -- .probe
```

Add agent names at the end to test only those. Each suite takes up to about 75 seconds.
