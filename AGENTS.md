# Working on Cortana

Cortana is a private Discord bot that hands work to coding agents on the user's Macs. Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing how the parts work together, and [docs/guide.md](docs/guide.md) for what users see.

## Commands

You need Bun 1.5 or later. It runs the TypeScript directly, so there is no build step while you work. `cortana install` and `restart` compile the background programs.

| Command | Use |
|---|---|
| `bun install` | Install dependencies |
| `bun run typecheck` | Check types |
| `bun run test` | All tests, with Discord and the agents faked |
| `bun test test/units.test.ts` | One test file |

Run `bun run typecheck` and `bun run test` before you finish. There is no linter or formatter, so match the surrounding code.

These checks use real agents and spend the user's plan, so ask before running them:

| Command | Run it after changing |
|---|---|
| `bun run check:cortana` | `src/hub/instructions.ts`. Checks what Cortana chooses for 40 requests, without starting anything. |
| `bun run check:agents` | How agents are started or configured. Add model names to limit it, and `--compiled` to compile Claude's adapter first. |
| `bun run check:relay` | Questions, files, reviews or pull requests. Discord and GitHub are stand-ins. |

`bun run check:handover` freezes and cuts off two hubs at random, to check that an outdated one never acts. Run it after changing `src/hub/lease.ts` or `src/hub/keeper.ts`.

## Code

- **Types must be erasable.** No enums, namespaces or parameter properties. Import local files with their `.ts` extension.
- **Validate at the edges.** Parse messages, settings and tool input with Zod.
- **Private state uses `#fields`.** Pass collaborators in as options, as `HubOptions` and `WorkerOptions` do, so that tests can replace them.
- **Comments say why,** in short plain sentences. Text shown to the user is plain and says what to do next.
- **Add a dependency only if** Bun or an existing one can't do the job.

## Rules to keep

- **Change `PROTOCOL`** in `src/protocol.ts` when hubs and workers of different versions could no longer understand each other.
- **Add database columns** through the `added` list of `openDatabase`, since existing databases must keep working.
- **Check `mayAct`** before the hub acts on anything, so that a replaced hub does nothing.
- **Redact before you cut.** Run text for Discord through `redactor` before shortening it, or half a key can stay visible.
- **Keep reviews and Cortana's session locked** by what their tools allow, not by instructions alone.
- **Start Bun programs through `withBun`** in `src/runtime.ts`. Otherwise Bun loads the `.env` and `bunfig.toml` of the project it starts in.
- **Get compiled programs through `Build`** in `src/compiled.ts`. It never returns one that is out of date, and Bun would run that without a warning.
- **Never push to a base branch or force a push** in `src/worker/pull-request.ts`.

## Safety while working

- Don't read or print `.env` or `~/.cortana/secrets.json`.
- Don't use the user's real `~/.cortana` for experiments. Set `CORTANA_HOME` to a temporary folder.
- Don't run `install`, `restart` or `uninstall` unless asked. They change the user's background programs, and a restart interrupts running tasks.

## Tests

Tests use `node:test` and live in `test/`. `test/helpers.ts` provides a fake chat and starts real hubs and workers, `test/fake-agent.ts` stands in for the agents, and `test/github.ts` for GitHub. Cover a behaviour change with a test.

## Git

- Branch from `main` as `type/short-description`. Changes reach `main` through a pull request.
- Commits and pull request titles use Conventional Commits: `type(scope): summary`, lowercase, imperative, 72 characters at most.
- One piece of functionality per pull request. Update the docs in the same one.
