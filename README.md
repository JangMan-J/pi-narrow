# pi-narrow

A sliding context window for the [JangMan-J fork of Pi](https://github.com/JangMan-J/pi).
The active model writes a handoff in the background while you keep working. After a swap, the model
sees one handoff, the recent exchanges that fit the overlap budget, and anything that arrived while
the handoff was being written. Pi keeps the session ID and full transcript.

Use Node 22.19.0 or later and Pi fork release `next-1a5a1a44da0b` or a build containing
[`0d15e68d0`](https://github.com/JangMan-J/pi/commit/0d15e68d0) and
[`b696d8051`](https://github.com/JangMan-J/pi/commit/b696d8051): the first stops Codex WebSocket
continuation after provider input transformations, the second adds batch yield, idle boundary commit
and boundary-triggered compaction. The older `c63297e48080` build replays reasoning bound to the
previous prefix. The Pi version number alone does not identify these fixes.

## What it does

1. **Spill.** A tool output over its threshold goes to a content-addressed SQLite store *before* it enters history.
   History holds a short mechanical preview (outline with line spans, grouped grep hits, head/errors/tail of a shell
   flood) plus `ref:<hash>`. No LLM call. `recall(ref, startLine, endLine | query)` reads exact lines back and warns
   when the live file changed since the snapshot.
2. **Stage.** On models whose reasoning signatures are not prefix-bound, an un-edited read rides one or two requests as
   `ModelRoute.ephemeralTail`, never in history, so the model edits from exact text without a recall round trip. A
   successful `edit`/`write` of that path evicts it. Staging is automatic wherever the provider allows it — there is
   no on/off toggle; on prefix-bound OpenAI Responses reasoning models it is skipped and `recall` is used instead.
3. **Synthesize.** At 136k input tokens by default, Narrow sends one background request (capped at medium reasoning
   effort) to the active physical model for handoff notes. It includes the projected conversation, system prompt, tools,
   prior handoff, tool evidence, and valid reasoning blocks. While Narrow is active, a prompt guideline asks the model
   to briefly checkpoint pivotal moments of understanding in its replies, and the synthesis prompt asks it to recount
   those pivotal moments and rescue unstated reasoning from pre-swap thinking blocks (including behind the retained
   recent messages whose thinking blocks are stripped on swap). Synthesis cannot execute tools, and its messages don't
   enter chat. Usage appears under `baton`.
4. **Swap.** As soon as a synthesis is ready, Narrow yields any remaining calls in an active tool batch or `codemode`
   script cleanly after the current call finishes, or commits immediately if the session has settled idle. Completed
   tool batches and user turns are both legal cuts, so long autonomous runs can swap repeatedly without waiting for a
   new user prompt. Entries arriving after the snapshot stay verbatim outside the overlap budget.
5. **Recover.** At the hard threshold a usable synthesis still lands. Without one, the stock Pi extension cancels any
   pending fork and triggers Pi's visible automatic compaction without aborting the active run (while `durable` uses
   its deterministic run-start fallback).

### Editing the handoff

Narrow seeds `~/.pi/agent/narrow/synthesis.md` from [the bundled prompt](synthesis.md) on the first
synthesis. Edit it as plain Markdown. Each fork rereads it. A blank file uses the default without
overwriting your file; deleting it restores the bundled prompt on next use. `PI_CODING_AGENT_DIR`
relocates the settings, prompt and SQLite store together.

The model decides what matters, including which decisions, corrections and failed attempts to preserve.
Narrow adds missing recent artifact handles and live dealer counts. It doesn't expand artifacts or
restore expired working slices. The next fork reads the current document and replaces it.

## Two entries, one engine (`src/engine/`)

| Entry | Host | Swap decided at | Anchor |
|---|---|---|---|
| `index.ts` | stock-style pi extension, `/narrow` | `turn_end` (compaction entry) | no extra anchor; the handoff follows the system and tools |
| `durable.ts` | `pi-durable` extension | run start (`beforeAgentStart` reset) | `BatonStateDoc.anchorUser0` retains the original first user message verbatim |

### What remains cacheable

After loading, toggling `/narrow on` or `off` preserves the tools and system prompt. First loading Narrow in an
existing session can change both. With native Sonnet 5.5, Pi added `recall` later in the conversation and kept
the opening prefix. On native Claude and Fireworks, a staged read places temporary file text after the cache
breakpoint. Expiring that text preserves the earlier prefix. Native Claude may need a full upload on a new thread.

A stock swap puts the summary at the start of the conversation. On routes that derive system text from the
opening message, that change can also invalidate the system prefix. A durable swap retains the original first
user message and places the summary after it. The provider can reuse the matching prefix up to the first change.
On native Claude, durable also marks the end of that opening message when a cache breakpoint is free. This
keeps it within reach even after a long tail pushes it outside Claude’s 20-block lookback. Later turns can
build on the new prefix. The background request preserves session affinity but disables stateful
continuation and requests SSE. A matching prefix makes cache reuse possible; provider-reported cache reads
measure actual reuse. [Live measurements and serializer checks](CACHE-REPORT.md)

### Pi CLI extension

Install the npm release in the fork with `pi install npm:@jangmanj/pi-narrow`. From a checkout, load it with
`pi -e ./index.ts`. Use `/narrow on` in a Pi session to activate the window.

```
/narrow on                 wrap the current model as narrow/active
/narrow off                back to the physical model; the extension goes inert (no virtual model, no spill/stage/swap, no writes); the tool set never changes
/narrow status             thresholds, synthesis, last swap prediction and result, spill and stage
/narrow soft 136k          start background synthesis at this many input tokens
/narrow tail 30k           overlap in tokens; tail off disables optional overlap
/narrow output 8192        synthesis output token budget
/narrow spill on|off       spill large tool outputs to the artifact store
/narrow swap               prepare now; adopt as soon as ready
/window                    inspector (Window + Activity tabs); reads the live model
/window refs               list stored artifact refs
/window activity           current branch’s timeline, token totals and estimated synthesis cost
/window synthesis          last completed handoff, even if Narrow later discarded it
```

### Reading the window

The footer shows **current / soft / hard** input tokens. For example, `Narrow 163k/160k/210k · ⠹ synthesizing 34s`
means the foreground is still using the original window. The spinner stops when the request finishes.
`ready` means the document is waiting for a turn boundary. `epoch 3` means the third replacement has landed.
`paused` means Narrow is configured but isn't routing the current model.

Transcript notices distinguish a completed request from a replacement. A replacement shows projected input
(`~`), retained bytes, exchanges and spill references. The next successful response supplies the measured
input. Both percentages compare with the last reported input before the swap, so new messages can affect
the result. If Narrow discards a document, holds the window or uses the emergency fallback, the notice
explains why.

In `/window`, use Tab to switch views, ↑/↓ or PgUp/PgDn to scroll and Ctrl+R to refresh. Activity uses UTC
and lists recent events first. Costs sum the branch’s recorded synthesis usage, not foreground requests
or calls that returned no usage. Pi stores notices and completed documents as custom session entries.
They survive a restart without adding messages to the prompt. Only an adopted summary enters model context.
Older sessions can show an adopted handoff and recorded usage, but not reasons that weren’t logged.

### pi-durable

The durable entry uses the host’s `@earendil-works/pi-virtual-models`, `pi-durable`, and Chord packages.
Run it in an application that provides those packages from the same fork.

```ts
import { narrowDurable } from "@jangmanj/pi-narrow/durable";

const narrow = narrowDurable({ target, config: { softCeilingTokens: 136_000 } });
const models = withVirtualModelRouting(baseModels, { models: [narrow.virtualModel] });
registry.install(narrow.extension);
await harness.root(ctx, { agent: { model: narrow.selection } });
narrow.inspect(root.id);        // epoch, synthesis status, last swap probe, ledger
narrow.sealDealer(root.id, id); // Jing: drop a Dealer's slot when its Receipt seals
```

Durable decides at run starts. Once enough older history can be reclaimed at the soft ceiling, it starts synthesis
and applies the swap at a later run start. A large opening message can itself exceed the hard ceiling. Durable
keeps that message verbatim and waits for later history to accumulate before cutting again. The host's
`CompactionTask` also handles a single run that outgrows its window.

## Config

`~/.pi/agent/narrow.json` (stock entry; `narrowDurable({ config })` takes the same keys):

| Key | Default | |
|---|---|---|
| `softCeilingTokens` | 136000 | start background synthesis; menu steps scale with the live model window (0.05×ctx … 0.70×ctx) |
| `hardCeilingTokens` | derived | optional override; by default soft × a multiplier decaying quadratically 1.25→1.1 across the soft ladder, clamped to 82% of the window |
| `keepRecentTokens`, `keepTail` | 30000, true | token budget of whole exchanges overlapping the snapshot; absolute breathing room for synthesis and model turns, not window-scaled |
| `synthesisMaxTokens` | 8192 | output budget (including reasoning where applicable), capped by the model |
| `spillEnabled`, `spillThresholdBytes` | true, 6 KiB | default per-tool threshold |
| `readSpillThresholdBytes`, `searchSpillThresholdBytes` | 8 KiB, 4 KiB | read / grep-find-ls |
| `spillRetentionBytes` | 64 MiB | artifact-store ceiling; oldest uncited refs prune past it (cited refs never prune) |
| `maxStageBytes`, `sliceTtlTurns` | 48 KiB, 2 | ephemeral working set; staging is always on where the provider allows it (skipped on prefix-bound OpenAI Responses reasoning models), not a toggle |

Ceilings are clamped to the physical model's window (soft at most 70%, hard at most 82%).

Version 1 settings load without modifying the file. The next settings save writes version 2.
`keepRecentBytes` (legacy bytes) converts at four bytes per token; `keepRecentTokens` is used as-is. The former
1,200-token helper default becomes 8,192; other `batonMaxTokens` values carry over. `batonModel` and
`batonThinkingLevel` no longer select a helper: synthesis follows the active model (capped at medium reasoning effort).
The enabled flag, thresholds, spill settings and physical target carry over.

## Develop

Needs the fork checked out next to this repo as `../pi` and set up with `.fork/install-tests.sh` (node_modules + build).
`scripts/link-fork.sh` points `node_modules` at the fork's (`PI_FORK_DIR` overrides `../pi`).

```
./scripts/link-fork.sh
npm run check     # tsc --noEmit, then both suites
npm test          # engine + stock handler tests, then the pi-durable end-to-end suite (vitest.durable.config.ts)
npm run smoke:pack # install the npm tarball and load its entries
```

## Release

For a new version, run `npm version patch` (or `minor` or `major`) and `git push --follow-tags`.
GitHub Actions publishes the tarball tested by CI. Before it creates the GitHub release, it checks that npm reports the same SHA-512 checksum and GitHub provenance. A rerun can finish a release whose upload already succeeded.

For the one-time publisher setup, start from a clean, pushed checkout with green CI. The preview works
while signed out of npm. Run the bootstrap in an interactive terminal.

```sh
npm run bootstrap:npm -- --dry-run
npm run bootstrap:npm -- --with-cleanup
```

The real run checks `npm whoami` and opens npm's web login if your session is missing or expired.
Approve the GitHub publisher link when npm prompts. After a stable release is on npm, `--with-cleanup` uses
the same login to reject the staged `0.0.0-bootstrap` and remove the `0.0.0-stage` placeholder. npm can ask
for a separate approval for each pending action. To defer cleanup, run `npm run bootstrap:npm` and use
`npm run bootstrap:npm -- --cleanup` later with your npm login.

Setup continues as soon as npm accepts the private stage. Leave the throwaway pending so an interrupted run can
reuse it. If you already approved the publisher link, resume with `npm run bootstrap:npm -- --from 3`.
Add `--with-cleanup` to include cleanup.
