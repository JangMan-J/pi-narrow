# Pi Narrow cache review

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

## Reproduced failures

| Failure | Fix and verification |
| --- | --- |
| Stock passed five positional arguments to Pi's single-record `appendUsage` API. A successful helper wrote an incomplete record and `getSessionStats()` threw. | Stock now writes the full usage record. The same helper completed and Pi returned session statistics. The change applies to newly written records. Older malformed records lack the usage values needed to reconstruct their totals. |
| Stock aged a staged read at the end of the turn that created it. A lifetime of one expired before the model saw the read. | The lifetime now counts successful assistant responses after the read becomes available. Tests exercise lifetimes of one and two and preserve the slice across errors and retries. |
| A disabled stock session still counted turns and wrote a Narrow ledger entry on shutdown. | Turn accounting now requires Narrow to be selected and enabled. The regression runs a complete disabled turn before shutdown. |
| Stock could prepend a summary while retaining the entire conversation. It could also expand a 21-character discarded prefix into a 573-character summary. | The cut decision accounts for what the new request actually saves. In the full-history fixture the next request kept all 17 preceding conversation messages. A separate fixture with older history still compacted. |
| Durable hooks spilled results and reset conversations using other models in the same registry. | Durable checks the conversation's selected model. Tests exercise physical and virtual selections and switching away with a staged read. |
| A 30k-token first message under a 28k hard ceiling caused three resets on three short follow-ups. Each retained the same opening message. | Durable accounts for the retained first message and the handoff before preparing or applying a cut. The test preserves the opening across short turns and compacts once enough later history is removable. Keeping that first message verbatim sets a lower bound on prompt size. |

## Verification

The original 51 tests passed while typechecking exposed the usage API mismatch. After the fixes, `npm run check`
passed all 67 tests, including 11 durable tests. Typechecking passed with TypeScript 6.0.3 and the fork's 7.0.2.
The permanent SDK regression exercises a tool call and both toggles through a real Pi session. The durable suite
also reopens a conversation and checks that its selected model and first-user anchor survive. [Stock SDK test](test/cache-prefix.test.ts) · [Stock handler tests](test/extension.test.ts) · [Durable integration tests](test/durable/narrow.test.ts)

Four isolated CLI replays captured 30 Fireworks-formatted requests after the fixes. Each session kept one affinity
ID. The two unhelpful cuts were skipped, preserving 17 of 17 and 3 of 3 preceding conversation messages.
The useful cut reduced serialized message content from about 61 kB to 25 kB.
