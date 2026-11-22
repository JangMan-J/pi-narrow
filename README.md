# pi-narrow

A zero-delay sliding context window for the JangMan-J/pi fork. Private: it depends on the fork's virtual-model
substrate (`feat/virtual-models`) and is not meant for stock pi.

Context stays inside a narrow band (default: prepare at 136k, swap back down to ~30k of recent tail) without a
blocking compaction, on the **same physical model**, so the provider cache stays valid between swaps.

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
4. **Swap.** The next boundary swaps `[ledger + digest]` (plus a verbatim tail) in as one entry. Above the hard ceiling
   a zero-LLM fallback swaps immediately. The tail covers exactly what the digest does not: nothing is lost in the gap.
5. **Measure.** The first response after a swap reports the real prompt size. `status` shows predicted vs actual.

## Two entries, one engine (`src/engine/`)

| Entry | Host | Swap decided at | Anchor |
|---|---|---|---|
| `index.ts` | stock-style pi extension, `/narrow` | `turn_end` (compaction entry) | none: the summary replaces `messages[0]` |
| `durable.ts` | `pi-durable` extension | run start (`beforeAgentStart` reset) | `BatonStateDoc.anchorUser0`, so the first-user billing hash never changes |

On Anthropic OAuth the stock entry changes `messages[0]` at each swap, which busts the cached system prompt once per
swap. Use the durable entry there.

### Stock pi

Load it with `-e ~/pi-narrow/index.ts` or list it under `extensions` in `settings.json`, then:

```
/narrow on                 wrap the current model as narrow/active
/narrow off                back to the physical model; the extension goes inert (no virtual model, no spill/stage/swap, no writes); the tool set never changes
/narrow status             window, helper, last swap predicted -> actual, spill, stage
/narrow soft 136k | hard 180k | tail 30k | tail off
/narrow baton meta/muse-ember-1.0 | same | auto      /narrow baton-thinking off|minimal|low
/narrow spill on|off       /narrow stage on|off       /narrow swap
```

### pi-durable

```ts
const narrow = narrowDurable({ target, config: { softCeilingTokens: 136_000 } });
const models = withVirtualModelRouting(baseModels, { models: [narrow.virtualModel] });
registry.install(narrow.extension);
await harness.root(ctx, { agent: { model: narrow.selection } });
narrow.inspect(root.id);        // epoch, helper note, last swap probe, ledger
narrow.sealDealer(root.id, id); // Jing: drop a Dealer's slot when its Receipt seals
```

Durable decides at run starts, not mid-run. The helper starts on the first run start at or above the soft ceiling and
the swap lands at a later one. durable's own `CompactionTask` stays enabled for a single run that outgrows the hard
ceiling.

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
```

## Not done

- Not exercised against a live model session yet; the suites use the faux provider.
- No `/narrow` dock panel and no TUI row to expand a spilled result.
- The seam-fork (`createCacheGuardedFork`) review job is not part of this package.
