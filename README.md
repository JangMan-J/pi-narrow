# pi-narrow

A sliding context window for the JangMan-J fork of Pi. It uses the fork’s virtual-model APIs.
Release tests use Pi 1.9.1 at fork revision `c63297e48080` and Node 22.19.0 or later. [Pi fork](https://github.com/JangMan-J/pi)

By default the extension starts considering a summary at 136k tokens and aims to keep about 30k tokens of recent history.
It routes ordinary turns to the same physical model with a stable prompt prefix that the provider can cache.

## What it does

1. **Spill.** A tool output over its threshold goes to a content-addressed SQLite store *before* it enters history.
   History holds a short mechanical preview (outline with line spans, grouped grep hits, head/errors/tail of a shell
   flood) plus `ref:<hash>`. No LLM call. `recall(ref, startLine, endLine | query)` reads exact lines back and warns
   when the live file changed since the snapshot.
2. **Stage.** An un-edited read rides one or two requests as `ModelRoute.ephemeralTail`, never in history, so the model
   edits from exact text without a recall round trip. A successful `edit`/`write` of that path evicts it.
3. **Baton.** At the soft ceiling a background helper (default `meta/muse-ember-1.0`) digests the aged **prose only**:
   user intent, corrections, trade-offs. File paths, SHAs, refs and Dealer status are never summarised; code renders
   them in a *mechanical ledger* instead, so they cannot drift.
4. **Swap.** At a turn boundary, Narrow can replace older history with `[ledger + digest]` and retain a verbatim
   tail. At the hard ceiling it can use a fallback summary without a helper call. It keeps the current prefix when
   the replacement would consume at least as much space. The tail includes turns that arrived during preparation.
5. **Measure.** The first response after a swap reports the real prompt size. `status` shows predicted vs actual.

## Two entries, one engine (`src/engine/`)

| Entry | Host | Swap decided at | Anchor |
|---|---|---|---|
| `index.ts` | stock-style pi extension, `/narrow` | `turn_end` (compaction entry) | none: the summary replaces `messages[0]` |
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
build on the new prefix. The standalone summary helper requests no cache retention.
The swap-size estimate counts total input tokens. On native Claude, `usage.cache_read_input_tokens` measures
actual reuse. [Cache verification report](CACHE-REPORT.md#native-anthropic)

### Pi CLI extension

Install the npm release in the fork with `pi install npm:@jangmanj/pi-narrow`. From a checkout, load it with
`pi -e ./index.ts`. Use `/narrow on` in a Pi session to activate the window.

```
/narrow on                 wrap the current model as narrow/active
/narrow off                back to the physical model; the extension goes inert (no virtual model, no spill/stage/swap, no writes); the tool set never changes
/narrow status             window, helper, last swap predicted -> actual, spill, stage
/narrow soft 136k | hard 180k | tail 30k | tail off
/narrow baton meta/muse-ember-1.0 | same | auto      /narrow baton-thinking off|minimal|low
/narrow spill on|off       /narrow stage on|off       /narrow swap
```

### pi-durable

The durable entry uses the host’s `@earendil-works/pi-virtual-models`, `pi-durable`, and Chord packages.
Run it in an application that provides those packages from the same fork.

```ts
import { narrowDurable } from "@jangmanj/pi-narrow/durable";

const narrow = narrowDurable({ target, config: { softCeilingTokens: 136_000 } });
const models = withVirtualModelRouting(baseModels, { models: [narrow.virtualModel] });
registry.install(narrow.extension);
await harness.root(ctx, { agent: { model: narrow.selection } });
narrow.inspect(root.id);        // epoch, helper note, last swap probe, ledger
narrow.sealDealer(root.id, id); // Jing: drop a Dealer's slot when its Receipt seals
```

Durable decides at run starts. Once enough older history can be reclaimed at the soft ceiling, it starts the helper
and applies the swap at a later run start. A large opening message can itself exceed the hard ceiling. Durable
keeps that message verbatim and waits for later history to accumulate before cutting again. The host's
`CompactionTask` also handles a single run that outgrows its window.

## Config

`~/.pi/agent/narrow.json` (stock entry; `narrowDurable({ config })` takes the same keys):

| Key | Default | |
|---|---|---|
| `softCeilingTokens` | 136000 | start preparing the baton |
| `hardCeilingTokens` | 180000 | zero-LLM fallback swap |
| `keepRecentTokens`, `keepTail` | 30000, true | verbatim tail; `keepTail: false` is a clean baton |
| `batonModel`, `batonThinkingLevel`, `batonMaxTokens` | `meta/muse-ember-1.0`, off, 1200 | helper; or `same` / `auto` |
| `spillEnabled`, `spillThresholdBytes` | true, 6 KiB | default per-tool threshold |
| `readSpillThresholdBytes`, `searchSpillThresholdBytes` | 8 KiB, 4 KiB | read / grep-find-ls |
| `stageReadSlices`, `maxStageBytes`, `sliceTtlTurns` | true, 48 KiB, 2 | ephemeral working set |

Ceilings are clamped to the physical model's window (soft at most 70%, hard at most 82%).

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

## Not done

- Native Claude and Fireworks request bodies were checked locally. Hosted cache-hit rates remain unmeasured.
- No `/narrow` dock panel and no TUI row to expand a spilled result.
- The seam-fork (`createCacheGuardedFork`) review job is not part of this package.
