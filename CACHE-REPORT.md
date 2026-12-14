# Pi Narrow cache review

## Same-model synthesis

December 14, 2026. Four synthetic stock Pi sessions used the `next-63fd68746595` SDK,
`openai-codex/gpt-6.3-astra` at low reasoning, a 16k soft threshold, a 60k hard threshold and a 12,000-byte
overlap budget. The opening inventory triggered synthesis. A foreground correction changed the inventory
label from ORCHARD to BIRCH while the fork ran. The next turn adopted the result. The first post-swap
reply used BIRCH in all four sessions. Each kept its session ID.

Counts below are provider-reported cache reads / total prompt tokens. Adoption time measures the
extension's `turn_end` handler returning the compaction draft, not Pi's subsequent commit or network latency.

| Fork transport | Fork reads | Fork time | Adoption | First post-swap | Following turn |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default | 0 / 20,336 | 7.35 s | 0.89 ms | 0 / 3,418 | 3,328 / 3,437 |
| SSE probe | 20,096 / 20,336 | 7.94 s | 0.74 ms | 0 / 3,491 | 3,456 / 3,510 |
| Default control | 0 / 20,334 | 8.52 s | 0.74 ms | 0 / 3,516 | 3,456 / 3,535 |
| SSE in extension | 20,096 / 20,336 | 7.78 s | 0.79 ms | 0 / 3,435 | 0 / 3,454 |

In the instrumented requests, the fork's serialized input began with the original input and the only
other differing body field was `max_output_tokens`. With continuation disabled, Pi's Codex adapter
uses a fresh session header for the isolated WebSocket but retains the foreground session header for SSE.
Narrow now requests SSE for the fork only. These are individual observations, not a cache-hit guarantee.
In the final run the correction finished in 2.61 s while synthesis was pending. The pre-swap prompt
was 23,253 tokens. Hosted cache behavior on other providers wasn't measured.

## Earlier helper and prefix tests

The following results describe the older prose helper, including its different caching policy.

December 11, 2026. The starting revision was `491480d`. Tests used Pi `1.9.1` from the fork release `next-c63297e48080`.

Pi Narrow preserves the reusable prompt prefix across ordinary turns and on/off toggles after the extension has loaded. A window swap deliberately replaces part of the conversation. Before the fixes, some swaps discarded a reusable prefix and made the next request larger.

## Observed requests

The stock CLI sent requests to a local HTTP endpoint using the Fireworks Qwen4 Max model configuration and its Anthropic Messages adapter. Each session had its own test data. The endpoint recorded the real request bodies and supplied synthetic responses, including usage counts to exercise the window thresholds. Hosted cache-hit rates and billing were outside this measurement. Fireworks documents exact prefix matching and session affinity as the basis for reuse. [Fireworks prompt caching](https://docs.fireworks.ai/guides/prompt-caching)

| Operation | What the provider could reuse |
| --- | --- |
| Ordinary turn or on/off toggle | The physical model, session affinity, tool definitions, system prompt and prior conversation prefix stayed stable. |
| Large read | The tool result held the preview and reference. Its cache breakpoint came before the temporary message containing the full file. |
| First load in an existing session | With Pi's default tools, loading Narrow added `recall` and updated the system prompt even when Narrow was disabled. This changes the previously warm prefix once. |
| Stock swap | The summary became the first conversation block. The tool and system sections still matched. In the useful-swap fixture, the next ordinary request matched all 16 conversation messages from the first post-swap request. |
| Durable swap | The first user message stayed in place. In a separate five-request Anthropic serializer check, one of five prior conversation blocks matched at the swap, then five of five matched on the following turn. |

## Native Anthropic

These replays used the fork’s built-in Claude models, the native Messages adapter and synthetic responses on an isolated transport. On Sonnet 4.6 and 5.5, ordinary stock turns and `/narrow` toggles preserved the tool definitions, system text, thinking settings and prior conversation. First loading Narrow into a resumed session changed the tool and system prefix on Sonnet 4.6. On Sonnet 5.5, Pi added `recall` later in the conversation and preserved the opening prefix.

| At a window swap | Prefix that still matched | Following ordinary turn |
| --- | --- | --- |
| Stock, Sonnet 4.6 and 5.5 | The marked tool and system sections matched. The summary changed the first conversation message. Even a newer turn kept verbatim (26,360 characters) fell after that change. | All prior conversation content from the first post-swap request matched. |
| Durable, Sonnet 4.6 and Opus 4.8 | The marked tools and system matched, plus the opening user block (1 of 5 prior conversation blocks). | 5 of 5 prior conversation blocks matched. |
| Durable, Sonnet 5.5 and Opus 5.5 | The same sections and opening user block matched (1 of 8 prior conversation blocks). | 7 of 7 prior conversation blocks matched. |

**The 20-block lookback.** Claude searches for a previous write at each breakpoint and up to 19 positions before it. A long retained tail can put the opening user message outside that search. Before this fix, durable marked the opener on its first request and kept only the recent conversation marker on a full post-swap request. Durable now also marks the last block of the retained opening user message when a slot is available. It keeps the recent breakpoint and its TTL, respects existing markers and the four-breakpoint limit, and leaves caching disabled when requested. This gives a qualifying, unexpired entry for the opener a direct lookup on a full resend. A changed or expired prefix still needs a fresh write. [Anthropic breakpoint lookback](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#how-prompt-caching-works)

In the Opus 4.8 regression, a useful swap discarded a 130,000-character reply and kept the recent 25-block user turn and its answer. The new thread’s full request marked conversation block 2 at the end of the original opener and block 30 at the newest message. With 27 blocks between them, the recent breakpoint alone could not reach the opener. [Native checkpoint regression](test/durable/anthropic-cache.test.ts)

**Scope of the measurements.** Separate Sonnet 4.6 captures using the standard Claude Platform bearer route showed the same stock swap boundary as the API-key route. Hosted cache hits and subscription sign-in remain unmeasured. In a hosted response, `usage.cache_read_input_tokens` counts tokens actually read from cache and `usage.cache_creation_input_tokens` counts new writes. [Anthropic cache usage](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance)

**Staged reads.** Pi placed the conversation breakpoint before the temporary file text. Moving or expiring that text changed the history held by the append-only message thread, so Pi sent the full conversation again. Across five requests on each durable model, Pi attempted three thread creations with staging enabled and one with staging disabled. The stable prompt before the temporary text remained eligible for cache reuse on a full resend. [Prompt caching on a thread](https://platform.claude.com/docs/en/build-with-claude/message-threads#prompt-caching-on-a-thread)

**Pi host issue.** Release `next-c63297e48080` sends top-level `system` and `tools` on native thread continuations, including with Narrow off. The original change cites a rejected continuation and a concern about tool availability. Anthropic’s API inherits both fields from the create request. Pi assembles this request after Narrow’s hook runs. [Original Pi change](https://github.com/JangMan-J/pi/commit/7023a0724ab79889e6559602017ef4ce8ea32070) · [Anthropic’s create-only fields](https://platform.claude.com/docs/en/build-with-claude/message-threads#what-to-send-on-each-request)

Three identical ordinary turns against a local endpoint enforcing that rule took four POSTs on the released host. It rejected the malformed continuation with HTTP 400, then accepted a full three-block retry and a full five-block follow-up. The host patch completed the same turns in three POSTs. Each continuation uploaded one new message. The patch also surfaces usage-limit errors directly and keeps recovery for thread errors. These counts establish the extra uploads. Anthropic documents thread-validation failures as occurring before model execution. [Pi draft PR 6](https://github.com/JangMan-J/pi/pull/6) · [Anthropic thread errors](https://platform.claude.com/docs/en/build-with-claude/message-threads#errors)

## Reproduced failures

| Failure | Fix and verification |
| --- | --- |
| Stock passed five positional arguments to Pi's single-record `appendUsage` API. A successful helper wrote an incomplete record and `getSessionStats()` threw. | Stock now writes the full usage record. The same helper completed and Pi returned session statistics. The change applies to newly written records. Older malformed records lack the usage values needed to reconstruct their totals. |
| Stock aged a staged read at the end of the turn that created it. A lifetime of one expired before the model saw the read. | The lifetime now counts successful assistant responses after the read becomes available. Tests exercise lifetimes of one and two and preserve the slice across errors and retries. |
| A disabled stock session still counted turns and wrote a Narrow ledger entry on shutdown. | Turn accounting now requires Narrow to be selected and enabled. The regression runs a complete disabled turn before shutdown. |
| Stock could prepend a summary while retaining the entire conversation. It could also expand a 21-character discarded prefix into a 573-character summary. | The cut decision accounts for what the new request actually saves. In the full-history fixture the next request kept all 17 preceding conversation messages. A separate fixture with older history still compacted. |
| Durable hooks spilled results and reset conversations using other models in the same registry. | Durable checks the conversation's selected model. Tests exercise physical and virtual selections and switching away with a staged read. |
| A 30k-token first message under a 28k hard ceiling caused three resets on three short follow-ups. Each retained the same opening message. | Durable accounts for the retained first message and the handoff before preparing or applying a cut. The test preserves the opening across short turns and compacts once enough later history is removable. Keeping that first message verbatim sets a lower bound on prompt size. |
| The stock summary helper inherited the conversation’s cache policy. A native Sonnet 4.6 request marked both the summary instructions and the one-off transcript for caching. | Both entries now request no cache retention for the standalone summary. The native request kept its instructions and transcript with zero cache breakpoints. The ordinary conversation retained its system and message breakpoints. |

## Verification

The original 51 tests passed while typechecking exposed the usage API mismatch. Revision `143e063` passed 67 tests. With the native Anthropic changes, `npm run check` passed 72 tests (57 stock and engine tests, 15 durable). Typechecking passed with TypeScript 6.0.3 and the fork’s 7.0.2. The stock SDK tests exercise the toggles, a spilled read and the native summary request. The durable tests cover a session reopen, different model selections, the four-breakpoint limit and mixed TTLs. [Stock SDK tests](test/cache-prefix.test.ts) · [Stock handler tests](test/extension.test.ts) · [Durable integration tests](test/durable/narrow.test.ts) · [Native Claude checkpoint tests](test/durable/anthropic-cache.test.ts)

Four isolated CLI replays captured 30 Fireworks-formatted requests after the fixes. Each session kept one affinity
ID. The two unhelpful cuts were skipped, preserving 17 of 17 and 3 of 3 preceding conversation messages.
The useful cut reduced serialized message content from about 61 kB to 25 kB.
