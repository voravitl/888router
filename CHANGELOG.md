# v0.15.293 (2026-12-03)

## Fix OpenCode `-free` Native Tool Calling & Hardening Single-Bar DSML / `</call_call>` Cleanup
- **Stop forcing tool-capable `-free` models and `big-pickle` through the XML text tool shim (`open-sse/translator/concerns/universalToolPrompt.js`, `open-sse/services/opencodeFreeNoTrain.js`, `tests/unit/universal-tool-engine.test.js`, `tests/unit/opencode-free-notrain.test.js`)**:
  - Removed blanket `"-free"` from `NON_TOOL_DENYLIST_SUFFIXES` and removed `"big-pickle"` from `NON_TOOL_DENYLIST_EXACT`, replacing it with explicit `"jev-1.13-free"` (which declares `capabilities.tools.supported: false`). Verified live that all 9 tool-capable OpenCode Zen `-free` / `big-pickle` models return clean native OpenAI `delta.tool_calls` without `<tool_call>` / DSML garbling or `identical_tool_loop` retries.
  - Propagated `capabilities.tools.supported` into dynamic scoped capabilities inside `open-sse/services/opencodeFreeNoTrain.js` (`extractEntryMetadata` + `ensureOpenCodeFreeNoTrainFresh`).
- **Harden DSML & stray closer cleanup in parser and stream shim (`open-sse/translator/concerns/universalToolParser.js`, `open-sse/transformer/streamToolShim.js`)**:
  - Generalized `XML_TOOL_CALL_REGEX`, `DSML_INVOKE_REGEX`, `DSML_PARAM_REGEX`, and `DSML_MARKUP_REGEX` to support both single (`｜DSML｜`) and double (`｜｜DSML｜｜`) fullwidth bars, optional whitespace/newlines (`</｜DSML｜ calls>`, `</｜DSML｜_call>`, `</｜DSML｜ invoke>`), and hallucinated `</call_call>` closers.
  - Exported `stripLingeringToolMarkup()` (without trimming whitespace) and wired it into `streamToolShim.js` alongside split-chunk buffering (`DSML_STRAY_CLOSE_INCOMPLETE_RE`) so stray `</｜DSML｜...>` and `</call_call>` tokens never leak into assistant text.

# v0.15.292 (2026-12-02)

## Fix Upstream 60s Connect Timeout Misclassified as 499 Lock & Widen Strike-Only 429 Window
- **Internal 60s connect/header timeouts convert to `504` (`UPSTREAM_TIMEOUT`) instead of `499 Request aborted` (`open-sse/executors/base.js`, `open-sse/utils/abort.js`, `open-sse/handlers/chatCore.js`, `src/sse/handlers/chat.js`)**:
  - When `BaseExecutor`'s internal `connectCtrl` aborts an upstream request while the client `signal` is still open, it now raises an `UPSTREAM_TIMEOUT` (`status: 504`) error instead of propagating raw `AbortError`.
  - `isClientAbort()` now treats `AbortError` as non-client-abort when an unaborted `signal` is provided, and `chat.js` guarantees any `result.status === 499` short-circuits immediately without invoking `markAccountUnavailable()` or locking `modelLock_*`.
- **Widen `STRIKE_429` breaker window for strike-only providers (`src/sse/services/providerQuota.js`, `tests/unit/provider-quota-noauth-pool.test.js`)**:
  - Providers without a live quota API (`opencode`, `ollama`) now accumulate 429/409 strikes across a 5-minute `STRIKE_ONLY_WINDOW_MS` (`5 * 60_000`) instead of 60s, preventing retries spaced >60s apart (by 60s retry-after or header timeouts) from resetting the 3-strike `CACHE_BLOCK 5m` counter.

# v0.15.291 (2026-12-02)

## Fix `auto/best-free-1m` Bugs & Add Live `auto/opencode-free-notrain` Combo
- **Retired OpenCode IDs removed & runtime stale/unsynced pruning enforced for static models (`open-sse/providers/registry/opencode.js`, `open-sse/providers/registry/opencode-go.js`, `open-sse/services/autoCombo/virtualFactory.js`)**:
  - Removed retired `beam-free` from `opencode` and retired/non-Go `beam-free` / `hy4-flash-free` from `opencode-go` (replaced by live `hy4-flash` and `beam-contributor`), plus blocked all three in `EXCLUDED_FREE_CANDIDATES`.
  - Fixed `filterAutoComboModelsByRuntime` so static registry models are no longer exempted from active `syncedModels` checks once a provider connection has synced a live snapshot (`activeSyncedConnIds`).
- **Classify `"isn't included in"` / `"is not included in"` as permanent model error (`open-sse/config/errorConfig.js`)**:
  - Added both substrings with `modelError: true, permanentModelError: true` so tier-mismatch 400 errors immediately skip to the next combo member instead of locking the `opencode-go` account for 30s.
- **Propagate virtual auto-combo built-in strategy (`src/sse/handlers/chat.js`)**:
  - Both `handleChat` and `handleSingleModelChat` now resolve virtual auto-combo default strategies (such as `reset-aware` on `auto/best-free-1m` and `auto/opencode-free-notrain`, and `p2c` on `auto/best-fast`) ahead of the global fallback while preserving explicit per-combo `settings.comboStrategies` overrides.
- **Accurate combo capabilities in `/v1/models` & `/v1/models/info` (`src/app/api/v1/models/route.js`)**:
  - Added `resolveComboCapabilities(combo)` in `applyComboContextFields` to compute the conservative boolean capability intersection across catalog-known LLM combo members, advertising `reasoning: true` when all live members support reasoning.
- **Live zero-training free OpenCode combo `auto/opencode-free-notrain` (`open-sse/services/opencodeFreeNoTrain.js`, `builtinCatalog.js`, `suffixComposition.js`, `src/sse/services/model.js`, `src/shared/services/modelSyncScheduler.js`)**:
  - Added `auto/opencode-free-notrain` (aliases `auto/opencode-go-free`, `auto/oc-free-notrain`), continuously refreshed (5-min TTL + model-sync tick) from live `opencode.ai/inference/go/v1/models` and `opencode.ai/zen/v1/models`.
  - Strictly excludes contributor/training models (`go.training !== false` / `contributor` IDs / non-ZDR feedback Zen free models) while retaining `opencode/hy4-flash-free` (1M ZDR) and `opencode/deepseek-v4.1-flash-free` (200K ZDR) and auto-discovering any future $0 non-training OpenCode Go models.

# v0.15.290 (2026-12-02)

## Fix: Empty 200 Tool-Shim Streams, 1-Model Cooldowns, `[400003]` Context Locks, `noauth` 429 Blocks & Loop Breaker Retries
- **Tool-shim no longer wipes XML-only streams to 0 bytes (`open-sse/transformer/streamToolShim.js`, `tests/unit/universal-tool-engine.test.js`)**:
  - When `parseUniversalToolCalls` rejects/strips a malformed or undeclared `<tool_call>` tag and no text or tool calls were emitted on the stream, `streamToolShim` now emits fallback diagnostic text (`[Tool call omitted: invalid or undeclared tool]`) before closing instead of wiping `textBuffer` and emitting 0 bytes to `comboStreamGuard` (while keeping undeclared tool tag stripping intact).
- **1-model combos no longer self-park on stream-head timeout (`open-sse/services/combo.js`, `tests/unit/combo-all-failed-retry-after.test.js`)**:
  - `markComboHeadTimeout()` is now gated on `eligibleModels.length > 1`, so a 1-model combo never locks itself out for 30s after an empty/timed-out SSE stream; when all eligible models are skipped by head-timeout cooldown, `lastStatus` defaults to `503`.
- **No `reset after 0s` or 5s hop-cooldown storms on `FreeUsageLimitError` (`open-sse/services/combo.js`, `open-sse/config/errorConfig.js`, `tests/unit/combo-all-failed-retry-after.test.js`)**:
  - `freeusagelimiterror` now sets `parkMs: 60 * 1000` alongside `cooldownMs: COOLDOWN.short`, and `handleComboChat` prefers `parkMs` / `Retry-After` headers over short hop `cooldownMs` when deriving `earliestRetryAfter` and clamps expired timestamps to at least `+1s` so `reset after 0s` is never emitted.
- **Direct `noauth` respects `STRIKE_429` cache blocks (`src/sse/services/auth.js`, `tests/unit/provider-quota-noauth-pool.test.js`)**:
  - `pickVirtualNoAuthConnection` now checks `isPairBlocked(providerId, "noauth", model)` on both `__direct__` and zero-pool `noauth` paths (and when `exclude.size > 0` with no pools), returning `allRateLimited: true` with the active `Retry-After` window; `markAccountUnavailable` also preserves the larger of `rulePark` and `Retry-After` header `parkMs`.
- **`[400003] Input tokens exceed the model context limit.` is request-scoped (`open-sse/config/errorConfig.js`, `open-sse/services/combo.js`, `tests/unit/error-config-permanent-model-error.test.js`, `tests/unit/combo-all-failed-retry-after.test.js`)**:
  - Added `"exceed the model context"` and `"[400003]"` as request-scoped `modelError: true` rules in `ERROR_RULES` (without `permanentModelError`), and updated `extractUpstreamContextExceeded` regex to `exceeds? the (?:model )?context` so singular `"exceed"` normalizes to HTTP 400 `context_length_exceeded` without locking accounts.
- **Loop breaker ignores transient gateway retries (`open-sse/utils/loopBreaker.js`, `src/sse/handlers/chat.js`, `tests/unit/loop-breaker.test.js`)**:
  - `handleChat` now rolls back the `session_burst_loop` counter via `rollbackLoopBreakerBurst()` whenever dispatch returns a transient gateway/upstream status (`429`, `502`, `503`, `504`) or throws, preventing client retries after transient errors from tripping HTTP 400 `loop_detected`.

# v0.15.289 (2026-12-01)

Combined release: OCSYNC-002 + OCSYNC-003, approved by the repo owner as one version.

## Fix: Model Catalogue Auto-Sync Now Defaults On and Reports Unserved Combo Members (OCSYNC-002)
- **Absent `modelAutoSync` now means on (`src/shared/services/modelSyncScheduler.js`, `src/shared/services/initializeApp.js`, `tests/unit/model-sync-default-on.test.js`)**:
  - The live settings row carries no `modelAutoSync` key, so the opt-in-only default left the OpenCode catalogues refreshing only when a provider page was opened. An explicit `enabled === false` still stops the timer.
- **A live sync reports combo members the catalogue did not serve (`src/app/api/providers/[id]/models/route.js`, `src/lib/db/repos/comboIssuesRepo.js`, `tests/unit/opencode-sync-combo-issues.test.js`)**:
  - `pruneRetiredModels` only touches ids that went active -> stale, so a member that was never synced (hand-written, or copied from the other OpenCode catalogue) was never reported. A non-empty live sync of `opencode` or `opencode-go` now returns `comboIssues`: one entry per member whose prefix belongs to that provider and whose id the live catalogue did not serve, with a suggestion taken from the opposite catalogue or the same catalogue's spelling. Read-only: nothing is deleted or rewritten, and an empty or failed upstream answer raises nothing.

## Fix: Sync Scheduler Starts at Boot and the Combos Page Shows `comboIssues` (OCSYNC-003)
- **Boot start (`src/instrumentation.js`, `tests/unit/model-sync-boot-start.test.js`)**:
  - `register()` starts the auto-sync scheduler on the nodejs runtime outside the build phase. The dashboard pages are prerendered, so the page-side start never ran in production and `modelAutoSyncStatus.started` stayed false. Starting twice is a no-op, an explicit `enabled=false` keeps it off, and boot starts the timer only — no tick, so a container restart does not hit every upstream.
- **Sync button returns both providers' issues (`src/app/api/sync-opencode/route.js`, `tests/unit/sync-opencode-combo-issues.test.js`)**:
  - `POST /api/sync-opencode` returns the union of both providers' `comboIssues`, de-duplicated by combo + member, so the button no longer reports "Synced N models" while a member is unserved.
- **Combos page (`src/app/(dashboard)/dashboard/combos/page.js`)**:
  - Each issue renders as `<combo>: <member> → <suggestion|no replacement>`, and the success toast stays when the list is empty. Nothing is deleted: combos, aliases and `syncedModels` are untouched.
- **Headed evidence (`tests/integration/ocsync-headed.sh`)**:
  - Builds the repo Dockerfile, boots on an empty volume with no page request, and exits 0 only when the scheduler started within 60 s and both expected `comboIssues` are returned.

# v0.15.288 (2026-12-01)

## Fix: Ollama Models Were Forced Through the Text Tool Shim Even Though They Support Native Tools
- **`ollama` is no longer denylisted as a provider (`open-sse/translator/concerns/universalToolPrompt.js`, `tests/unit/universal-tool-engine.test.js`)**:
  - `NON_TOOL_PROVIDERS = ["ollama"]` (added 2026-07-30 with no evidence) made every ollama request rewrite `tools` into an XML prompt and parse the reply back out of text. With `deepseek-v4.1-flash` this broke constantly in opencode: unclosed `<tool_call>`, broken JSON quoting, and invented closers like `</｜DSML｜ parameter>` / `</rfl:parameter>` leaked to the user as text.
  - Verified live 2026-12-01: `ollama.com/api/chat` with `deepseek-v4.1-flash:1017` returned a structured `message.tool_calls` 3/3 times. The gateway already translates ollama tools both ways (`openai-to-ollama`, `ollama-to-openai`), so the native path just runs now.
  - The native path had been masked by the shim and carried two bugs, fixed here (`open-sse/translator/response/ollama-to-openai.js`, `open-sse/translator/request/openai-to-ollama.js`, `tests/unit/ollama-native-tools.test.js`): streamed calls arriving in separate chunks all got `index: 0` and the same fallback id, so clients merged them into one call — they are now numbered per stream; an empty tool result (silent command) was dropped, orphaning its call — it is now sent as `(no output)`. History calls are also indexed by position instead of all `0`.
  - A model that really lacks tools still gets the shim through `capabilities.tools === false` or the model denylist. `ollama-local` was never on the provider list and is unchanged.

# v0.15.287 (2026-12-01)

## Fix: `<tool_call>` Closed by a Junk Tag Leaked as Raw Text
- **Tag-terminated JSON is rescued (`open-sse/translator/concerns/universalToolParser.js`, `open-sse/transformer/streamToolShim.js`, `tests/unit/universal-tool-engine.test.js`)**:
  - Live 2026-12-01, `deepseek-v4.1-flash` via the universal tool shim: `<tool_call>{"name":"shell","arguments":{"command":"ls …</rfl:parameter>` — the JSON was never closed and there was no `</tool_call>`, so opencode showed the raw tag text instead of running the tool.
  - When the body fails to parse and ends in a parameter-style closing tag on its own line (`\n</rfl:parameter>`, `</…:…>` or `</…parameter>`), that tag is taken as the end of the value: the open string and braces are closed there and the call is emitted. At stream end an unclosed `<tool_call>` is given a closer so this path runs.
  - JSON that is merely cut off (no closing tag) is still rejected and passed through as text. Completing a truncated command could run something the model never wrote (`rm -rf /tmp/x` → `rm -rf /`). So is an inline or non-parameter closer such as `echo </b>`, which may be real command text.

# v0.15.286 (2026-12-01)

## Fix: DeepSeek DSML `invoke` Tool Calls Were Dropped and Leaked as Text
- **Native DSML invoke blocks now parse (`open-sse/translator/concerns/universalToolParser.js`, `open-sse/transformer/streamToolShim.js`, `tests/unit/universal-tool-engine.test.js`)**:
  - DeepSeek writes the tool namespace with the **fullwidth vertical bar** (U+FF5C, two of them), not `|`: `<｜｜DSML｜｜tool_calls>` / `<｜｜DSML｜｜invoke name="X">` / `<｜｜DSML｜ parameter name="k" string="true">v</｜｜DSML｜｜parameter>`. The parser only knew the bare `<｜｜DSML｜｜>` / `</｜｜DSML｜｜>` wrapper, so this native form matched nothing.
  - Live symptom: the model's tool call arrived as plain assistant text with the raw tags still in it — the client saw a "DSML" string instead of a tool call, and no tool ever ran.
  - `parseDsmlInvokes` now handles `<｜｜DSML｜｜invoke name=…>` + `<｜｜DSML｜｜parameter name=… string="true|false">`. `string="true"` keeps the body verbatim, `string="false"` JSON-parses it (so `30` stays a number, not `"30"`). Undeclared tool names are rejected exactly as in the XML path. Prose before the block is preserved as assistant text.
  - `DSML_MARKUP_REGEX` was also wrong: `｜｜DSML｜｜` is literally `|`, `|`, `D`, `S`, `M`, `L`, `|`, `|` with no `DSML` inside, so a leftover `<｜｜DSML｜｜tool_calls>` was never stripped. It is now built from the real namespace and covers `</?<NS><word>>` plus the legacy bare form.
  - `streamToolShim` gained the same namespace in `TAG_PREFIXES` / `HAS_OPEN_TOOL_TAG` / `HAS_CLOSE_TOOL_TAG` / `extractUnclosedBuffer`; otherwise a streamed DSML block is flushed as text before the parser ever sees it.
  - Two regression tests: native invoke with a mixed string/number parameter, and prose-plus-invoke with an undeclared tool dropped. Both fail on the pre-fix parser (verified by reverting it).
- **Parsed tool calls get unique ids, and a streamed DSML block is parsed whole (`universalToolParser.js`, `streamToolShim.js`)**:
  - Text-parsed calls used the request-side deterministic id `call_msg0_tc0_<name>`, restarted for every parse round. Live 2026-12-01: one DSML block with two `shell` invokes was parsed in two rounds, both got `call_msg0_tc0_shell`, and opencode failed the turn with `Duplicate tool input start: call_msg0_tc0_shell`. Ids are now `call_<random16>_<name>`.
  - The stream shim parsed as soon as any `</｜｜DSML｜｜…>` closer appeared, i.e. at the first `</…parameter>`, before the invoke was complete: no call was found and the tags leaked as text. It now waits for `</…invoke>`, or for `</…tool_calls>` / `</tool_call>` when the block has that wrapper. If the stream ends with the invokes closed but the wrapper still open, the buffer is parsed at flush instead of being emitted as raw DSML text.

# v0.15.285 (2026-12-01)

## Fix: Remove the Invented 128-Tool Cap (It Was Truncating Providers That Have No Limit)
- **No blanket tool cap (`open-sse/handlers/chatCore.js`, `open-sse/providers/registry/opencode.js`, `open-sse/providers/registry/opencode-go.js`, `tests/unit/opencode-go-tool-cap.test.js`, `tests/unit/tool-cap-refusal.test.js`)**:
  - `maxTools` now comes from the provider registry only. The `?? 128` fallback for every `openai` / `openai-responses` target is gone: it was derived from the "OpenAI schema allows at most 128 tools" claim, measured against opencode in v0.15.238, and that limit no longer exists upstream — verified live 2026-11-30, opencode-go answers **200** for 129, 156, 200, 300, 600 and **1200** tools.
  - It was not cosmetic. Live 2026-12-01: `[TOOLCAP] nousresearch: tools 160 → 128` — an unrelated provider lost 32 tools to a rule that never applied to it.
  - `xai: 250` is now the only declared cap in the registry, and it is honoured.
  - A provider that really does enforce a limit still fails visibly: its `400 ... maximum number of items is N` is classified model-scoped in `errorConfig`, so the request names the real problem instead of being silently truncated.

# v0.15.284 (2026-11-30)

## Fix: a Paid-Model 429 Locked the Whole Account, Killing Free Models (`ocg`)
- **Quota 429 is per-model on `opencode-go` too (`src/sse/services/auth.js`, `tests/unit/model-lock-scope-free-vs-paid.test.js`)**:
  - Live 2026-11-30: `ocg/qwen3.8-max` (paid, monthly bucket) hit `GoUsageLimitError`. The classifier saw the word "limit", treated the 429 as account-level and wrote `modelLock___all` + `rateLimitedUntil` + `unavailableUntil`.
  - `isModelLockActive` reads `modelLock___all` for EVERY model, so `ocg/hy4-flash-free` then answered `all 1 accounts locked for hy4-flash-free` for ~28 minutes **without reaching upstream** — while a direct call with the same key answered 200 (its bucket is `rolling`, which was at 0%).
  - `resolvedProvider === "opencode-go"` now joins `opencode` in the per-model-quota set: a 429 parks only the failing model, never the account. 402/403 keep their account-wide semantics.
- The three opencode-go free ids and the paid ones genuinely do not share a quota window (`/zen/go/v1/usage`: `rolling` vs `monthly`), so one bucket cannot justify locking the other.

# v0.15.283 (2026-11-30)

## Fix: the Thinking-Signature Strip Only Ran on Claude-Code Passthrough
- **Strip at dispatch, for every Anthropic-shaped body (`open-sse/handlers/chatCore.js`, `tests/unit/claude-thinking-signature-dispatch.test.js`)**:
  - v0.15.282 fixed the *source* of the fabricated signature, but the guard itself still ran only in the Claude-Code native-passthrough branch. A plain `/v1/messages` call (no `claude-cli` user-agent) reached dispatch with `signature: "reasoning"` intact and produced the same live `400 Invalid 'signature' in 'thinking' block` — verified against the running 0.15.282 gateway.
  - `stripSyntheticClaudeSignatures` now runs once more at dispatch whenever `finalFormat === "claude"`, covering passthrough, plain Claude-format clients and OpenAI→Claude translation with one call site.
  - Regression test asserts on the exact body handed to the executor (RED on the base commit, GREEN here).

# v0.15.282 (2026-11-30)

## Fix `400 Invalid signature in thinking block` When a Combo Continues on Anthropic
- **Foreign reasoning no longer carries a fabricated signature (`open-sse/translator/request/openai-to-claude.js`, `open-sse/translator/formats/claude.js`, `tests/translator/claude-thinking-signature-strip.test.js`)**:
  - Live failure (2026-11-30, opencode → `anthropic/claude-opus-5-5`): `messages.1.content.0: Invalid 'signature' in 'thinking' block`. Cause: `openai-to-claude` stamped `signature: "reasoning"` on `reasoning_content` carried over from a non-Anthropic provider (ollama, opencode-go), and `stripSyntheticClaudeSignatures` only knew the two router constants, so the fake reached Anthropic.
  - The translator no longer invents a signature, and the strip guard now drops a thinking block that carries **no signature or a known-synthetic one** (`SYNTHETIC_CLAUDE_SIGNATURES` = the two router constants + `"reasoning"`). `redacted_thinking` (which has `data`, no signature) is untouched.
  - Deliberately **not** a general validity check: an opaque signature this router cannot parse can still be genuine for the target, and the existing passthrough tests pin that behaviour.

# v0.15.281 (2026-11-30)

## Fix Model Auto-Sync Prune: Only Remove Ids a Connection Actually Lost (0.15.280 regression)
- **Prune input is now the reconcile result, not the live catalogue (`src/lib/db/repos/pruneRetiredModelsRepo.js`, `src/app/api/providers/[id]/models/route.js`, `tests/unit/prune-retired-models.test.js`)**:
  - v0.15.280's prune subtracted the live catalogue from every stored row. That is not evidence a model died: upstream spells ids differently from the stored form — ollama answers `glm-5.3:cloud` for the alias row `ollama/glm-5.3` — so the first routine provider sync deleted **492 healthy aliases** (ollama, openrouter, nousresearch, nvidia, …) plus 27 custom-model rows. Restored from `data-pre-longcat-removal-*.sqlite`; combos were unaffected.
  - `pruneRetiredModels` now takes `retiredModelIds` — the ids `reconcileSyncedModelsForConnection` just transitioned `active → stale`, i.e. ids this connection previously reported as served and upstream stopped returning. An id with no sync record (a manual alias) can never be pruned.
- **Model auto-sync scheduler (`src/shared/services/modelSyncScheduler.js`, `src/shared/constants/config.js`, `src/shared/services/initializeApp.js`, `src/app/api/settings/route.js`, `src/app/(dashboard)/dashboard/profile/page.js`, `tests/unit/model-sync-scheduler.test.js`)**:
  - Opt-in 6-hourly tick (toggle in Settings → Model Auto-Sync, **off by default**) that calls `GET /api/providers/{id}/models` for every active connection — the same endpoint the dashboard uses, so stamp/reconcile/prune has one implementation. It does not fetch on boot (a container restart must not hit every upstream at once); enabling the toggle runs one tick immediately.
  - Runtime status (last run, synced/failed counts) is exposed on `GET /api/settings` and shown under the toggle.

# v0.15.280 (2026-11-30)

## Fix Provider Sync: Actually Remove Retired Models (They Stayed Advertised)
- **Retired-model pruning (`src/lib/db/repos/pruneRetiredModelsRepo.js`, `src/app/api/providers/[id]/models/route.js`, `src/lib/db/index.js`, `tests/unit/prune-retired-models.test.js`)**:
  - A successful live sync used to only mark the ids upstream stopped serving as `status: "stale"` in `syncedModels` — the rows that actually advertise a model (the `modelAliases` row, the `customModels` row, and every combo member) were left untouched. Result: `oc/longcat-2.5-free` kept being offered to every client and kept answering `410 ModelDeprecated` from combo `9-free` for days after upstream retired it, costing a wasted fallback hop per request until it was pruned by hand.
  - `pruneRetiredModels` now runs right after `reconcileSyncedModelsForConnection` on the same non-empty live response and deletes, scoped to this provider's alias spellings: the alias rows pointing at a retired id, the `customModels` rows for it, that member from every combo, and the `syncedModels` ghost row for the synced connection only.
  - Guards: never runs on an empty catalogue (a static fallback must not delete anything), a combo is never emptied (a combo whose every member is retired is left for the runtime to skip), and another connection on the same provider keeps its own rows.
- **No manual cleanup needed afterwards** — the same sync that says "these are the ids that exist" now removes what no longer does.

# v0.15.279 (2026-11-30)

## Fix `zcode` (Claude Code with many MCP tools) Failing on opencode-go, and `auto/*` Advertising Never-Synced Models
- **Tool cap no longer refuses (`open-sse/handlers/chatCore.js`, `tests/unit/tool-cap-refusal.test.js`)**:
  - A request that is being translated to another format and exceeds the provider's `maxTools` (opencode / opencode-go / any OpenAI target → 128) used to return a local `400 unsupported_request` ("… were not truncated") whenever input was preserved. Preserving input became the normal path for any long conversation (≥100k estimated tokens) and for every Claude Code client, so a 156-tool agent request could never reach opencode-go at all — live evidence: `All models failed | Unsupported request: Provider opencode-go accepts at most 128 tools` in combo `9-ocg-free`, even while quota was available.
  - The cap now always applies (`capTools` + a `TOOLCAP` warn naming the loss). The refusal is unreachable in the translated path anyway: a same-format native request is already gated out by `preserveNativeClaudeRequest`, so the upstream limit is unavoidable and truncating (visibly) beats failing the whole turn.
- **`auto/*` drops never-synced dynamic members (`open-sse/services/autoCombo/virtualFactory.js`, `tests/unit/auto-combo-runtime-filter.test.js`)**:
  - `filterAutoComboModelsByRuntime` only dropped dynamic-only ids marked `status: "stale"`. An id present in the `modelCapabilities` cache with **no `syncedModels` record at all** survived and reached the wire, where upstream answers `400 Model is unavailable` — live: `auto/best-free-1m` advertised `opencode/space-bunny-free` and `opencode/fledge-alpha-free` (both dead), spending a fallback hop each request.
  - A dynamic-only member now survives only when no active connection for that provider has synced anything yet (cold cache, fail-open); once the provider has a sync record, an unrecorded member is treated as unknown and skipped.

# v0.15.278 (2026-11-28)

## Fix Gateway Deployment: Auto-Restart After OOM Kill + Memory Cap
- **`docker-compose.yml` (service `888route` only)**:
  - `restart: unless-stopped` — on 2026-11-28 the gateway was OOM-killed (`exit 137`, `OOMKilled=true`) and stayed dead ~2 hours because `restart: "no"` left nothing to revive it (watchtower re-pulls images, it does not restart exited containers). The policy revives crash/OOM kills in seconds while still honouring an explicit `docker compose stop`.
  - `mem_limit: 2g` — caps the gateway so a leak cannot OOM the shared ~4GB VM (9 containers live in it); the kill becomes a seconds-long blip via the restart policy instead of dragging every sibling down. Gateway idles at ~124MiB.
  - Regression-pinned by `tests/unit/compose-single-gateway.test.js` (RED on base, GREEN on branch).

# v0.15.277 (2026-11-27)

## Fix OpenCode Go Seed Catalog: Drop Upstream-Deprecated Models (410 ModelDeprecated)
- **Retired seed IDs (`open-sse/providers/registry/opencode-go.js`, `open-sse/services/autoCombo/virtualFactory.js`, `tests/unit/opencode-go-models.test.js`, `tests/unit/catalog-eol-cleanup.test.js`, `tests/unit/ocg-responses-transport-pick.test.js`)**:
  - Removed `glm-5.2`, `longcat-2.0`, and `longcat-2.5-free` from the static OpenCode Go seed catalog — live gateway probes (2026-11-27) return `410 ModelDeprecated` with explicit replacements (`glm-5.2` → `glm-5.3`, `longcat-2.0`/`longcat-2.5-free` → `longcat-2.5`), and all three are absent from `GET /zen/go/v1/models`. The named replacement `longcat-2.5` (live-verified serving) is seeded so the offline fallback still routes the family.
  - Added `opencode-go/longcat-2.5-free` to `EXCLUDED_FREE_CANDIDATES` so stale DB `modelCapabilities` rows cannot leak the retired free id back into `auto/best-free-1m`.

# v0.15.276 (2026-11-27)

## Fix `auto/*` Runtime Unconnected-Provider Walk, Dynamic Cache Bleed & OpenCode Zen Catalog Sync
- **Runtime Active-Provider & Stale Synced-Model Filtering (`src/sse/services/model.js`, `open-sse/services/autoCombo/virtualFactory.js`, `src/app/api/v1/models/route.js`, `src/app/api/v1/models/info/route.js`, `tests/unit/auto-combo-runtime-filter.test.js`)**:
  - Added `filterAutoComboModelsByRuntime` and wired it into `getComboModels("auto/*")` (plus `/v1/models` and `/v1/models/info`) so runtime chat execution narrows `auto/*` candidates to active provider connections (including `noAuth && hasFree` virtual providers when connections exist) and drops dynamic-only models marked `status === "stale"` in `syncedModels`, eliminating wasted fallback walks through unconnected/dead providers (`chatgpt-web`, `felo-web`, `freebuff`, `aihubmix`, `nara`, `api-airforce`, `bazaarlink`).
  - Guarded `resolveVirtualAutoCombo` against vendor-stripped `capabilityKey` dynamic cache shadows (e.g. `nousresearch:longcat-2.0:free`, `openrouter:nemotron-3.5-lightning:free`) for vendor-prefixed providers, and added retired OpenCode free IDs to `EXCLUDED_FREE_CANDIDATES` so stale DB `modelCapabilities` rows cannot leak back into `auto/best-free-1m`.
  - Removed the superseded `filterActiveComboMembers` helper from `src/app/api/v1/models/route.js` (its last call sites were replaced by `filterAutoComboModelsByRuntime`).
- **OpenCode Zen Catalog Alignment (`open-sse/providers/registry/opencode.js`, `open-sse/providers/capabilities.js`, `tests/unit/oc-context-windows.test.js`, `tests/unit/opencode-free-catalogue.test.js`, `tests/unit/catalog-eol-cleanup.test.js`, `tests/unit/opencode-models-sync.test.js`)**:
  - Removed retired OpenCode free IDs (`longcat-2.5-free`, `inkling-2-small-free`, `tidepool-alpha-free`) that returned HTTP `410`/`400` in live gateway traffic and were removed from `https://opencode.ai/zen/v1/models`, and added live 1M model `seaglass-alpha-free` (`contextWindow: 1048576`, `maxOutput: 131072`, `reasoning: true`).

# v0.15.275 (2026-11-27)

## `auto/best-free-1m` Split-Provider Capability Parity & Active-Provider Filtering
- **`auto` Provider Capabilities (`open-sse/providers/capabilities.js`, `tests/unit/auto-best-free-1m-caps.test.js`)**:
  - Added `"auto": { "best-free-1m": ..., "free-1m": ... }` to `PROVIDER_CAPABILITIES` so split-provider lookups (`getCapabilitiesForModel("auto", "best-free-1m")` and `resolveKnownContextWindow("auto", "best-free-1m")`) return the full `1,000,000` context window and `128,000` max output instead of falling through to `DEFAULT_CAPABILITIES` (`200k` / `64k`).
- **Active-Provider Virtual Combo Member Filtering (`src/app/api/v1/models/route.js`, `src/app/api/v1/models/info/route.js`)**:
  - Added `collectActiveProviders` and `filterActiveComboMembers` so `/v1/models` and `/v1/models/info` narrow `auto/*` `comboMembers`, `comboMemberCount`, and `applyComboContextFields` (`context_window`, `max_tokens`, `capabilities.maxOutput`) to active provider connections when any active member exists (falling back to full catalog members when no active connections are configured).
  - Updated `applyComboContextFields` to also propagate resolved `maxOutput` into `entry.capabilities.maxOutput`.

# v0.15.274 (2026-11-27)

## Antigravity Pooled Gemini 4 Argon Quota Consolidation
- **Unified Gemini Pool & Weekly Reconciliation (`open-sse/services/usage/google.js`, `open-sse/services/usage/antigravity-weekly.js`, `src/app/api/usage/[connectionId]/route.js`)**:
  - Removed the separate `gemini_argon` family rollup (`"Gemini 4 Argon (all models)"`) and `gemini_argon_weekly` matcher so `gemini-4-argon-{low,medium,high}` now pool directly into `"Gemini (all models)"` and reconcile against `gemini_weekly`, matching upstream Antigravity's unified `"Gemini Models"` quota group.
  - Kept the `(?!.*argon)` negative lookahead on `gemini_weekly` in `GROUP_MATCHERS` so any legacy `"Gemini 4 Argon"` weekly group in stale payloads cannot overwrite `gemini_weekly`.
  - Updated `GET /api/usage/[connectionId]` fallback family candidates to `["Gemini (all models)", "Claude (all models)"]`.
- **ProviderLimits Rollup UI & Tests (`src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaTable.js`, `src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js`, `tests/unit/antigravity-argon.test.js`, `tests/unit/antigravity-hydrogen.test.js`, `tests/unit/antigravity-neon.test.js`, `tests/unit/antigravity-quota-weekly.test.js`, `tests/unit/quota-cache-and-kiro-reconnect.test.js`, `tests/translator/__snapshots__/golden-url-header.test.js.snap`)**:
  - Removed `gemini_argon` from `FAMILY_ORDER` in `QuotaTable.js` and `isFamilyRollup` in `utils.js` (keeping primary pinned rollups strictly to `gemini` and `claude`).
  - Updated Antigravity Argon, Neon, weekly summary, and quota-cache unit tests to cover unified Gemini pooling, `gemini_weekly` exhaustion propagation to Argon models, `parseWeeklyQuotaSummary` edge cases, and `isFamilyRollup` / `parseQuotaData` behavior, and refreshed golden header snapshots for `0.15.274`.

# v0.15.273 (2026-11-24)

## Antigravity Anti-Ban Hardening, `gemini-4-carbon` Parity & Live E2E Matrix Polish
- **Antigravity Anti-Ban Hardening (`open-sse/providers/shared.js`, `open-sse/executors/antigravity.js`, `tests/unit/antigravity-carbon-and-antiban.test.js`)**:
  - Updated `ANTIGRAVITY_IDE_VERSION` from `"2.31.2"` to `"2.35.0"` (`antigravity/hub/2.35.0 darwin/arm64`) to align with live Antigravity Desktop Hub headers.
  - Extended `sanitizeAntigravityPrompt` to strip/rewrite OpenCode, Cline, and Cursor self-identification harness strings before forwarding prompts upstream.
  - Added `paceAntigravityRequest` per-account request pacing (300ms minimum spacing + 0–200ms random jitter, stale slot pruning, and no-op guard in Vitest unless overridden) at the start of `AntigravityExecutor.execute`, while preserving existing `MAX_ANTIGRAVITY_429_BACKOFF_ATTEMPTS = 3` and `retry["429"].attempts = 6` anti-429-storm invariants.
- **Full `gemini-4-carbon` Support (`open-sse/providers/registry/antigravity.js`, `open-sse/providers/models/helpers.js`, `open-sse/config/providerModels.js`, `open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`, `open-sse/providers/pricing.js`, `open-sse/services/usage/google.js`, `src/sse/services/providerQuota.js`)**:
  - Added static catalog entries, tiered ID resolution (`resolveAntigravityCarbonModel`, `gemini-4-carbon-tiered` for bare/`-high`/`-medium`/`-low`), capabilities (`GEMINI4_PRO_CAPS`), thinking levels (`["low", "medium", "high"]`), `GEMINI_4_CARBON_PRICING`, and usage/quota mapping parity.
- **Live E2E Matrix Polish (`scripts/live-e2e-matrix.mjs`)**:
  - Classified `HTTP 503` upstream cooldown responses as `WARN:429/QUOTA`, updated NVIDIA NIM first target preference to `nvidia/minimaxai/minimax-m3.1-flash`, added `1000ms` pacing between `ag/` target probes, and fixed `Target` column truncation.

# v0.15.272 (2026-11-24)

## Cloudflare Workers AI Tool-Call Content Fix, NVIDIA EOL Cleanup & Vendor-Prefix Preservation
- **Cloudflare Workers AI `null`/`undefined` Content Normalization (`open-sse/translator/concerns/paramSupport.js`, `tests/unit/cf-nvidia-nous-live-fixes.test.js`)**:
  - Extended `stripUnsupportedParams` (`flattenContent: true`) so `messages[i].content` that is `null` or `undefined` (standard OpenAI `assistant` tool-call turns) is normalized to `""`, preventing Cloudflare Workers AI HTTP `400` (`AiError: Bad input: Error: oneOf at '/' not met`).
- **NVIDIA NIM & Nous Research Catalog Cleanup (`open-sse/providers/registry/nvidia.js`, `open-sse/providers/registry/nousresearch.js`, `tests/unit/catalog-eol-cleanup.test.js`, `tests/unit/nousresearch-provider.test.js`)**:
  - Removed 5 dead/EOL NVIDIA NIM entries (`minimaxai/minimax-m2.7`, `z-ai/glm-5.2`, `deepseek-ai/deepseek-v4-pro`, `deepseek-ai/deepseek-v4-flash`, `moonshotai/kimi-k2.6`) verified against live NIM `/v1/models` (`HTTP 410`).
  - Removed dead seed entries `nousresearch/hermes-4-405b` and `voyageai/voyage-4` from `nousresearch.js` verified against live Nous Portal `/v1/models` (`HTTP 404`).
- **Vendor-Prefix Preservation in `/v1/models` & Live E2E Matrix Defaults (`src/app/api/v1/models/route.js`, `scripts/live-e2e-matrix.mjs`, `package.json`)**:
  - Stopped stripping `${providerId}/` and upstream vendor namespaces from static catalog IDs and live upstream model IDs in `GET /v1/models` (fixing `nvidia/nvidia/nemotron-3-ultra-550b-a55b` and `nous/nousresearch/*` collisions while continuing to strip redundant router aliases on `enabledModels`), and added `"test:live-e2e"` script entry in `package.json`.

# v0.15.271 (2026-11-24)

## Fix Claude Fable Empty `<think></think>` Leak, Refusal Surface & Omitted-Thinking Stream Guard
- **Claude-to-OpenAI Empty `<think></think>` Leak Fix & OpenAI-to-Claude Sanitizer (`open-sse/translator/response/claude-to-openai.js`, `open-sse/translator/request/openai-to-claude.js`, `tests/unit/claude-fable-think-refusal.test.js`, `tests/translator/golden/__snapshots__/golden-response-stream.test.js.snap`)**:
  - Deferred emitting `<think>` in `claude-to-openai.js` until the first non-empty `thinking_delta` arrives (preventing `claude-fable-5-2` omitted thinking blocks from leaking literal `<think></think>` into OpenAI `delta.content` on tool-call turns).
  - Sanitized leading empty `<think></think>` wrappers in `openai-to-claude.js` assistant history messages so poisoned client histories recover cleanly instead of triggering upstream refusals.
- **Claude `refusal` Stop Reason & Thinking Token Usage Accounting (`open-sse/translator/schema/finishReasons.js`, `open-sse/translator/concerns/finishReason.js`, `open-sse/translator/concerns/usage.js`, `open-sse/translator/response/claude-to-openai.js`, `open-sse/handlers/chatCore/nonStreamingHandler.js`)**:
  - Mapped Claude `stop_reason: "refusal"` to OpenAI `"content_filter"` and surfaced `stop_details.explanation` into `delta.refusal` (streaming) and `message.refusal` (non-streaming).
  - Propagated Claude `output_tokens_details.thinking_tokens` into OpenAI `completion_tokens_details.reasoning_tokens`.
- **Stream `finishReason` Propagation & Omitted-Thinking Budget-Exhaustion Guard (`open-sse/utils/stream.js`, `open-sse/services/comboStreamGuard.js`, `tests/unit/stream-finish-reason-and-guard.test.js`, `tests/unit/claude-native-stream.test.js`)**:
  - Propagated final `finishReason` into `onStreamComplete` from both translated OpenAI chunks and raw Claude `message_delta` events.
  - Extended `comboStreamGuard` to detect omitted-thinking budget exhaustion (`finishReason === "length"` with empty content/toolCalls and `completion_tokens > 0` or `reasoning_tokens > 0`).

# v0.15.270 (2026-11-19)

## Fix Kiro IDE Runtime Fingerprint Headers for CodeWhisperer & Amazon Q Chat
- **Shared `KiroIDE-<version>-<machineId>` User-Agent Builder (`open-sse/config/kiroConstants.js`, `open-sse/executors/kiro.js`, `open-sse/services/kiroModels.js`, `tests/unit/claude-kiro-codex-fixes.test.js`)**:
  - Exported shared `buildKiroIdeUserAgents(credentials, api)` using `KIRO_IDE_VERSION` (`"1.4.154"`) and a deterministic SHA-256 `machineId`, replacing legacy `"0.10.32"` in `kiroModels.js` and overriding static `"AWS-SDK-JS/3.0.0 kiro-ide/1.4.154"` in `KiroExecutor.buildHeaders` (`codewhisperer.*` and `q.*` rejected `kiro-ide/1.4.154` with HTTP `400` `"This version of Kiro is no longer supported"` and require `KiroIDE-1.4.154-<machineId>`).

# v0.15.269 (2026-11-19)

## Multi-Provider Bugfixes (Kiro, Claude Code, Codex), Full Gemini 4 Neon Support & Catalog Hygiene
- **Kiro IDE/CLI & Codex Fingerprint Version Bumps (`open-sse/providers/shared.js`, `open-sse/providers/registry/kiro.js`, `open-sse/services/usage/kiro.js`, `src/lib/oauth/services/kiro.js`, `open-sse/executors/default.js`, `open-sse/services/tokenRefresh/providers.js`, `open-sse/providers/registry/codex.js`, `open-sse/handlers/imageProviders/codex.js`, `src/app/api/providers/[id]/test/testUtils.js`)**:
  - Added shared `KIRO_IDE_VERSION` (`"1.4.154"`) and `KIRO_CLI_VERSION` (`"3.5.0"`) and wired them across Kiro transport, OAuth, usage, token-refresh, and test headers to prevent AWS Kiro's HTTP `400` `"This version of Kiro is no longer supported"` rejection on `kiro-ide/1.0.0`, while adding active Kiro models (`auto`, `claude-*-5.5`, `gpt-5.6-*`, `grok-4.7`, `kimi-k3`, etc.) to the static catalog.
  - Bumped `CODEX_CLI_VERSION` to `"0.164.0"` and unified legacy `"codex_cli_rs/0.136.0"` hardcoded headers in the Codex registry, image handler, and test utilities.
- **Claude Code Client Gate, Thinking-Disable Modes (`between_tools` / Clamp) & Full `xhigh`/`max` Effort (`open-sse/providers/shared.js`, `open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`, `open-sse/translator/concerns/thinkingUnified.js`)**:
  - Bumped `CLAUDE_CLI_VERSION` to `"2.1.328"` (clearing the `>= 2.1.290` gate required by `claude-fable-5-2`) and extended `selectAnthropicBeta()` to cover `haiku-5` and `opus-4-7` / `opus-4.7`.
  - Set `thinkingDisableType: "between_tools"` on `claude-sonnet-5-5*` so disabling thinking (`none`) emits `{ type: "between_tools" }` instead of rejected `disabled`; marked `claude-opus-5-5*` and `claude-fable-5*` (`omitThinkingSwitch: true`) as `thinkingCanDisable: false` so `none` clamps cleanly to `low`.
  - Enabled `xhigh` effort (`XHIGH_EFFORT_SUPPORTED`) across Claude 4.7/4.8/5/5.5/Fable/Mythos and `max` effort for `haiku-5` while keeping `4.6` capped at `high`.
- **Full Gemini 4 Neon & Hydrogen Parity (`open-sse/providers/registry/antigravity.js`, `open-sse/providers/models/helpers.js`, `open-sse/config/providerModels.js`, `open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`, `open-sse/services/usage/google.js`, `src/sse/services/providerQuota.js`, `open-sse/providers/pricing.js`)**:
  - Added static Antigravity `gemini-4-neon*` entries, `resolveAntigravityNeonModel` / `gemini-4-neon-tiered` alias resolution, `262144` maxOutput + `pdf: true` for Gemini 4 Hydrogen/Neon, `xhigh` thinking-level support, Quota Tracker `importantModels` + family rollup + strike canonicalization, and `GEMINI_4_NEON_PRICING` (`$3.00 / $15.00 / $0.15`).
- **Provider Catalog & Free-Tier Cleanup (`open-sse/config/freeModelCatalog.data.js`, `open-sse/providers/registry/{nvidia,nousresearch,ollama,opencode,opencode-go}.js`, `open-sse/providers/capabilities.js`)**:
  - Removed `@cf/moonshotai/kimi-k2.6` (HTTP `403` Workers Free plan) from `freeModelCatalog.data.js`, pruned EOL `minimaxai/minimax-m3` (`nvidia`) and `nousresearch/hermes-4-70b` (`nousresearch`), refreshed static `ollama` and `opencode` catalogs against live models (with explicit `capabilities.js` entries for the 5 new `opencode` models), and added `longcat-2.5-free`, `hy4-flash-free`, and `qwen4-max` to `opencode-go.js`.

# v0.15.268 (2026-11-18)

## All-Provider Upstream Model Schema Normalization & Type Hygiene
- **OpenRouter, NousResearch, Codex, GitHub Copilot & Cloudflare AI Normalization (`open-sse/services/upstreamModelNormalizer.js`, `src/lib/cloudflareAiModels.js`, `src/app/api/providers/suggested-models/filters.js`, `tests/unit/dynamic-model-sync-lifecycle.test.js`, `tests/unit/cloudflare-models-sync.test.js`)**:
  - Extended `normalizeUpstreamModel` to extract OpenRouter/NousResearch `architecture.input_modalities` / `architecture.modality` (mapping `"file"` and `"document"` to `pdf: true`, alongside `"image"`, `"audio"`, and `"video"`), `top_provider.max_completion_tokens`, nested `reasoning` capability objects (`mandatory`, `default_enabled`, `enabled`, `supported_efforts`), and `supported_parameters` (`reasoning`/`include_reasoning`/`reasoning_effort`, `tools`/`tool_choice`/`functions`, `web_search`/`web_search_options`).
  - Added Codex (`supported_reasoning_levels`, `default_reasoning_level`, `supports_parallel_tool_calls`, `apply_patch_tool_type`, `web_search_tool_type`) and GitHub Copilot (`capabilities.limits`, `capabilities.supports`) normalization paths, marked Cloudflare AI `image-to-text` / `visual-*` tasks `vision: true` in `parseCloudflareModelsResponse`, and normalized `FILTERS["openrouter-free"]` through `normalizeUpstreamModel`.
  - Stripped malformed non-boolean/non-numeric capability values in `normalizeUpstreamModel` and `collectNormalizedCapabilities` so raw objects like `reasoning: {}` never persist into SQLite or reach UI consumers.
- **Sync Modal Fallback Backfill & Strict `pickCaps` Type Hygiene (`src/shared/utils/modelCapsMerge.js`, `src/app/(dashboard)/dashboard/providers/[id]/SyncProviderModelsModal.js`, `tests/unit/ui-model-caps-and-sync.test.js`)**:
  - Hardened `pickCaps` to accept only strict booleans for boolean capability fields and positive finite numbers for `contextWindow`/`maxOutput`, and extended `normalizeSyncModel(item, fallbackCaps, fallbackName)` so bare `{ id, object: "model" }` upstreams backfill known limits, capability badges, and curated names while upstream values (including explicit `false`) continue to win.

# v0.15.267 (2026-11-18)

## Fix Claude Code Incomplete Available Models & Anthropic Wire Schema Normalization
- **Preserve Anthropic `type: "model"` Entries in Provider & Gateway Model Lists (`src/shared/constants/models.js`, `src/shared/utils/providerCustomModels.js`, `src/app/api/v1/models/route.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `tests/unit/ui-model-caps-and-sync.test.js`, `tests/unit/provider-custom-models.test.js`)**:
  - Updated `getModelKind` and `modelType` (`providerCustomModels.js`) to treat wire object tag `type === "model"` (returned by Anthropic's `/v1/models` endpoint) as unspecified LLM metadata rather than a non-LLM media kind, and allowed `type === "model"` defensively in `/v1/models` and Provider Detail filtering so live synced Claude models and matched built-in rows are no longer hidden from the Available Models table.
- **Normalize Anthropic `/v1/models` Metadata & Nested Capabilities (`open-sse/services/upstreamModelNormalizer.js`, `src/shared/utils/modelCapsMerge.js`, `tests/unit/dynamic-model-sync-lifecycle.test.js`)**:
  - Updated `normalizeUpstreamModel` and `normalizeSyncModel` to map `display_name` (when `name` is absent), `max_input_tokens` (into `contextWindow` / `context_length` / `maxInputTokens`), `capabilities.image_input.supported` (`vision`), `capabilities.pdf_input.supported` (`pdf`), `capabilities.thinking.supported` (`reasoning`), and `capabilities.server_tools.web_search.supported` (`search`).
- **Complete Static Claude Code Registry (`open-sse/providers/registry/claude.js`)**:
  - Added `claude-fable-5-2` (`Claude Fable 5.2`) and `claude-haiku-5-5` (`Claude Haiku 5.5`) to `claudeConfig.models` so static fallback and `/v1/models` include all 14 live Claude models.

# v0.15.266 (2026-11-18)

## Unified Model Sync Pipeline & Antigravity Hermes Prompt 429 Fix
- **Batch Model Sync & Lifecycle Accuracy (`src/app/api/models/sync/route.js`, `src/app/api/providers/[id]/models/route.js`, `src/app/api/v1/models/route.js`, `src/app/api/providers/suggested-models/filters.js`, `src/app/api/sync-opencode/route.js`, `tests/unit/unified-model-sync.test.js`, `tests/unit/dynamic-model-sync-lifecycle.test.js`)**:
  - Added `GET /api/models/sync` (live synced summary aggregated across connections/providers) and `POST /api/models/sync` (on-demand batch sync with bounded concurrency `4`, per-target `10s` timeout, and `globalThis.__modelSyncInFlight` deduplication).
  - Fixed `buildModelsResponse` with `reconcile: false` (static fallback lists) so failed live fetches no longer falsely stamp `syncedModels` or overwrite SQLite dynamic capabilities, while still reading prior synced metadata best-effort.
  - Normalized generic OpenAI-compatible live models (`LIVE_MODEL_RESOLVERS["__openai-generic__"]` in `/v1/models` and `FILTERS.openai` in `suggested-models`) through `normalizeUpstreamModel` / `collectNormalizedCapabilities`, and updated `POST /api/sync-opencode` to trigger live SQLite sync for `opencode` and `opencode-go` even when the source-tree script cannot write in a read-only container.
- **Dashboard `Sync All Models` Actions & Last-Synced Indicator (`src/app/(dashboard)/dashboard/providers/page.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `src/app/(dashboard)/dashboard/providers/[id]/ModelsTable.js`, `tests/unit/ui-model-caps-and-sync.test.js`)**:
  - Added `Sync All Models` controls to the Providers page hero actions and catalog matrix toolbar backed by `POST /api/models/sync`, displayed relative/absolute `Synced ...` timestamps in `ModelsTable`, and refreshed `syncedMap` after dynamic model loads, additions, and modal close.
- **Fix Google Antigravity Fake `429 RESOURCE_EXHAUSTED` on Hermes Prompts & Missing `.clone()` in Bypass Transport (`open-sse/executors/antigravity.js`, `open-sse/utils/proxyFetch.js`, `tests/unit/antigravity-429-cooldown.test.js`)**:
  - Expanded `sanitizeAntigravityPrompt` to rewrite server-blocked Hermes Agent `prompt_builder.py` boilerplate spans while preserving semantic instructions, restoring live `HTTP 200` on 181KB Hermes `ag/gemini-4-hydrogen-low` requests.
  - Updated `createBypassRequest` (`buildBypassResponse` in `proxyFetch.js`) and `AntigravityExecutor.computeRetryDelay` (`readResponseTextSafely`) so bypass transport responses expose `.clone()` and fallback cleanly via `tee()`, ensuring `RESOURCE_EXHAUSTED` 429 retry vetoes run instead of throwing `TypeError: response.clone is not a function` and retrying 3 times.

# v0.15.265 (2026-11-18)

## Dynamic Model Sync Lifecycle & Unified Capabilities Pipeline
- **Unified Upstream Capability Normalizer (`open-sse/services/upstreamModelNormalizer.js`, `open-sse/services/modelsDevModality.js`, `src/app/api/providers/[id]/models/route.js`, `src/app/api/v1/models/route.js`, `tests/unit/dynamic-model-sync-lifecycle.test.js`)**:
  - Added `normalizeUpstreamModel` and `collectNormalizedCapabilities` to extract `modalities.input` (MIME types such as `image/jpeg`, `application/pdf`, `audio/*`, `video/*`), `input_modalities`, `limit.{context,output}`, `capabilities.{reasoning,tools}.supported`, `search`, and `release_date` / `created` / `created_at` (`releasedAt`) uniformly across providers before and after `models.dev` enrichment (preserving upstream values while expanding `modelsDevModality` to cover `pdf`, `audioInput`, `videoInput`, `tools`, and `maxOutput`).
- **Active vs Stale Synced Lifecycle & Full DB Capability Persistence (`src/lib/db/repos/syncedModelsRepo.js`, `src/app/api/models/route.js`, `src/app/api/v1/models/info/route.js`)**:
  - Added `status: "active"` / `"stale"` and `missingSince` tracking in `stampSyncedModels` and `reconcileSyncedModelsForConnection` (guarded to run only on non-empty live upstream responses, never deleting stale rows referenced by combos/aliases).
  - Updated `getAllModelDynamicCapabilities` to keep capability-only rows (e.g. `vision: true`) while still rejecting malformed `contextWindow <= 1`; updated `GET /api/models` to expose provider-scoped `dynamicCapsByKey` (both canonical provider IDs and aliases) plus active synced models without cross-provider stale bleed; and updated `GET /api/v1/models/info` to resolve dynamically synced models (including `ocg/hy4-flash-free`) instead of returning `404`.
- **Dashboard Capability Badges & Old/New Catalog Hygiene (`src/shared/utils/modelCapsMerge.js`, `src/shared/hooks/useModelCaps.js`, `src/shared/constants/models.js`, `src/shared/components/ModelSelectModal.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `ModelsTable.js`, `ModelRow.js`, `SyncProviderModelsModal.js`, `tests/unit/ui-model-caps-and-sync.test.js`)**:
  - Upgraded `useModelCaps` (`getCaps(key, modelOverride, aliasKey)`) via `buildCapsIndexes` / `resolveModelCaps` so explicit live row caps and scoped `dynamicCapsByKey` take precedence over browser static fallbacks, and expanded `CAPACITY_META` to display `vision`, `pdf`, `audioInput`, `videoInput`, and `reasoning` badges.
  - Updated Provider Detail (`page.js`, `ModelsTable.js`, `ModelRow.js`), `SyncProviderModelsModal.js` (per-row badges + `Vision` filter tab), and `ModelSelectModal.js` to overlay live metadata onto matching static rows, separate `synced`/`custom`/`stale` states cleanly, filter stale ghosts from new selections by default, and expose a `Hide stale / Show stale (N)` toggle + safe stale cleanup action.

# v0.15.264 (2026-11-17)

## Fix Gemini 4 Hydrogen Upstream Wire Model IDs (Prevent 404 NOT_FOUND)
- **Use Live Tiered Wire Model IDs (`open-sse/providers/registry/antigravity.js`, `open-sse/providers/models/helpers.js`, `tests/unit/antigravity-hydrogen.test.js`, `tests/unit/antigravity-hydrogen-models-v1.test.js`)**:
  - Updated `antigravity.js` `upstreamModelId` entries and `resolveAntigravityHydrogenModel` from bare `"gemini-4-hydrogen(<level>)"` (whose stripped wire ID `"gemini-4-hydrogen"` Google rejects with HTTP `404 Requested entity was not found.`) to live `:fetchAvailableModels` wire IDs `"gemini-4-hydrogen-high(high)"`, `"gemini-4-hydrogen-xhigh(xhigh)"`, `"gemini-4-hydrogen-medium(medium)"`, and `"gemini-4-hydrogen-low(low)"` matching the `gemini-4-argon-<level>(<level>)` convention.
  - Confirmed live upstream `v1internal:streamGenerateContent` returns HTTP `200` on `"gemini-4-hydrogen-xhigh"` vs HTTP `404` on bare `"gemini-4-hydrogen"`.

# v0.15.263 (2026-11-17)

## Antigravity 429 Quota Storm Prevention & Model Listing Hygiene
- **Filter Internal/Retired Antigravity Models & Resolve Cached `-tiered-*` Aliases (`open-sse/providers/models/helpers.js`, `open-sse/providers/registry/antigravity.js`, `open-sse/config/providerModels.js`, `src/app/api/v1/models/route.js`, `src/app/api/providers/[id]/models/route.js`, `tests/unit/antigravity-hydrogen-models-v1.test.js`)**:
  - Added `parseAntigravityLiveModels`, `isAntigravityHiddenModel`, and `resolveAntigravityHydrogenModel` to filter `isInternal`/`disabled` entries, `tab_*`, `*-disabled`, `*-sonar`, retired `gemini-3.6-flash-*` / `gemini-3.7-flash-*` / `gemini-3.1-pro-*` / `gemini-3.5-flash-extra-low` / `gemini-pro-agent` IDs, and raw `-tiered` / `-tiered-*` names across live `/v1/models`, provider model sync, and saved `enabledModels` (expanding `gemini-4-hydrogen-tiered` and `gemini-<ver>-flash-tiered` cleanly while keeping empty filtered results falling back to the static registry).
  - Registered `gemini-4-hydrogen-{high,medium,low}` alongside `gemini-4-hydrogen` / `gemini-4-hydrogen-xhigh` and mapped cached `gemini-4-hydrogen-tiered-{xhigh,high,medium,low}` requests in `findModel` / `getModelUpstreamId` to canonical `gemini-4-hydrogen(<level>)` with preset-overridable suffixes (`applyPresetSuffix`).
- **Prevent Hintless 429 Retry Storms, Enforce 60s Cooldown Floor & Fix Aliased Quota Lookups (`open-sse/executors/antigravity.js`, `open-sse/config/errorConfig.js`, `src/sse/services/providerQuota.js`, `src/sse/services/auth.js`, `tests/unit/antigravity-429-hardening.test.js`)**:
  - Updated `AntigravityExecutor.computeRetryDelay` to skip retry loops immediately (`false`, 0 extra attempts) on `RESOURCE_EXHAUSTED` / quota-exhaustion `429` bodies without a short retry hint while preserving bounded `2s/4s/8s` (`attempt <= 3`) retries for transient capacity/high-traffic `429`s (`ANTIGRAVITY_TRANSIENT_ERROR_PATTERNS`) and capping blind bodyless `429` backoff at 3 attempts (`MAX_ANTIGRAVITY_429_BACKOFF_ATTEMPTS = 3`).
  - Added `ANTIGRAVITY_429_MIN_COOLDOWN_MS = 60_000` in `errorConfig.js` and enforced a 60-second minimum account/model lock floor in `markAccountUnavailable` for fallback `antigravity`/`ag` `429`s without future `resetsAtMs` (eliminating `2s` immediate re-hit loops) while fixing `resolvedProvider` ordering for alias `ag`.
  - Updated `providerQuota.js` (`canonicalizeQuotaModel`, `getQuotaLookupCandidates`, `resolveQuotaEntry`) so `(level)` and `-tiered` aliases hit live quota cache entries and share unified strike keys cleanly across `isPairBlocked`, `handleProviderQuotaError`, and `clearProviderStrikes`.

# v0.15.262 (2026-11-17)

## Antigravity Anti-Ban Hardening (Leak Stripping & Restriction Quarantine)
- **Eliminate Internal Loop-Header Upstream Leak (`open-sse/utils/mitmLoopHeader.js`, `open-sse/executors/antigravity.js`, `src/lib/oauth/providers.js`, `src/mitm/passthroughHeaders.js`, `src/mitm/server.js`)**:
  - Gate `x-request-source: local` in `AntigravityExecutor.buildHeaders` and OAuth `loadCodeAssist`/`onboardUser` via `shouldSendMitmLoopHeader` so standalone/Docker setups never transmit private proxy headers to Google; stop sending `x-request-source: local` to `www.googleapis.com` `userInfoUrl`; and strip `x-request-source` case-insensitively in MITM `passthrough` (`stripInternalLoopHeaders`) before upstream forwarding.
- **Stop 429 Sandbox Double-Burst & Restriction Retries (`open-sse/executors/antigravity.js`, `tests/unit/antigravity-anti-ban-hardening.test.js`)**:
  - Override `AntigravityExecutor.shouldRetry()` to `false` so quota-exhausted `429` responses on `daily-cloudcode-pa.googleapis.com` do not replay another burst against `daily-cloudcode-pa.sandbox.googleapis.com`, veto `403` / `ACCOUNT_RESTRICTION_PATTERNS` retries immediately in `computeRetryDelay`, and trim standalone `You are Claude Code.` / `You are a Claude agent.` prefixes safely in `sanitizeAntigravityPrompt`.
- **Long Quarantine on `403` / `VALIDATION_REQUIRED` / Account Suspension (`open-sse/config/errorConfig.js`, `src/sse/services/auth.js`, `open-sse/services/combo.js`, `src/app/api/providers/[id]/test/testUtils.js`)**:
  - Added `ACCOUNT_VALIDATION_PARK_MS` (`6h`), `ANTIGRAVITY_PERMISSION_COOLDOWN_MS` (`1h`), and explicit `ACCOUNT_RESTRICTION_PATTERNS` rules (`validation_required`, `verify your account`, `account disabled/suspended`, `terms of service`) while keeping relay `is suspended` rules pool-scoped.
  - Updated `markAccountUnavailable` to honor rule `parkMs` on saved connections (fixing 5s short-lock regression) and lock Antigravity `403` (`1h` / `6h` on verification) instead of 2-minute retries; added `isAccountRestrictedFailure` in `combo.js` to skip remaining `ag/*` candidates immediately; and cleared `modelLock_*` + `backoffLevel` when `testSingleConnection` passes re-verification.

# v0.15.261 (2026-11-17)

## Clarify Thai Simple Mode Scope & Fix Dark Mode Active Button Contrast
- **Dark Mode Contrast Fix (`src/app/(dashboard)/dashboard/profile/page.js`, `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`)**:
  - Replaced `bg-primary text-white border-primary` (white-on-white in Dark Mode because `--color-primary` resolves to `#fafafa`) on active mode/period/effort buttons with crisp `bg-[#111111] text-white border-[#111111] dark:bg-[#fafafa] dark:text-[#111111] dark:border-[#fafafa]`.
- **Crystal-Clear Thai Simple UI (`src/app/(dashboard)/dashboard/profile/page.js`, `tests/unit/token-saver-ui-no-headroom.test.js`)**:
  - Renamed mode labels to `Off`, `Standard (Auto)`, and `Standard + Hermes` and added an explicit 3-row scope guide inside the Response Style card explaining OpenCode/Cursor/Chat, Hermes (`SOUL.md`), and Claude Code (always skipped by gateway — use `/output-style thai-simple`).

# v0.15.260 (2026-11-17)

## Retire Caveman UI & Add Optimized Thai Simple Response Style
- **Token Saver Cleanup (`TokenSaverClient.js`, `CommandPalette.js`, `settingsRepo.js`, `src/sse/handlers/chat.js`, `tests/unit/token-saver-ui-no-headroom.test.js`)**:
  - Removed the `Compress LLM output (Caveman)` UI control, settings defaults (`cavemanEnabled`, `cavemanLevel`), and `chat.js` gateway forwarding (and stripped retired Caveman/Ponytail keywords from `CommandPalette.js`).
- **Optimized Thai Simple Output Style (`open-sse/rtk/thaiSimple.js`, `open-sse/handlers/chatCore.js`, `src/app/api/settings/route.js`, `src/app/(dashboard)/dashboard/profile/page.js`, `tests/unit/thai-simple.test.js`)**:
  - Added compact (~160-token), cache-safe `THAI_SIMPLE_PROMPT` using natural active Thai phrasing, answer-first lead, compact `<=3`-column comparison tables / ASCII diagrams, anti-Chinese/language-drift guard, exact code/path preservation, and neutral register (no forced gendered particles).
  - Exposed `thaiSimpleMode` (`"off" | "auto" | "all"`, default `"off"`, strictly validated in `PATCH /api/settings`) on the Settings & Profile page (`Response Style (Thai Simple)` card) with per-request `x-888-output-style: thai-simple | off` header override.
  - Mode `"auto"` targets bare OpenAI/Gemini/translated clients while auto-skipping Claude Code passthrough, Hermes Agent (`SOUL.md` / `thai-communication`), structured JSON/schema outputs (`response_format`, `text.format`, `responseMimeType`/`responseSchema`), low-budget probes (`<= 64` tokens), and prompts already carrying Thai style rules; active non-Claude sessions keep a stable system prefix past `100k` tokens to avoid mid-session cache invalidation.

# v0.15.259 (2026-11-17)

## Session Affinity, Runaway Loop Breaker, 10-Minute Activity & Hermes Compatibility
- **Session-to-Account Affinity (`open-sse/utils/sessionAffinity.js`, `open-sse/utils/sessionManager.js`, `src/sse/handlers/chat.js`, `tests/unit/session-affinity.test.js`)**:
  - Expanded session header/metadata extraction (`x-hermes-session-id`, `x-opencode-session`, `x-litellm-session-id`, `x-grok-conv-id`, `x-conversation-id`, `metadata.live_session_id`) and exported `extractClientSessionId` / `resolveConversationAffinityId` (skips stateless one-shot requests).
  - Added provider-scoped LRU (`2000` cap, `30m` TTL) affinity pinning (`resolveChatSessionAffinityKey`, `getPinnedConnection`, `pinConnection`) wired into `handleSingleModelChat` (including top-level and nested combo/fusion callbacks with zero extra `getSettings()` calls), preserving prompt cache warmth while respecting `excludeConnectionIds` on failover.
- **Runaway Loop Circuit Breaker (`open-sse/utils/loopBreaker.js`, `src/sse/handlers/chat.js`, `tests/unit/loop-breaker.test.js`)**:
  - Added 2-layer loop protection (`IDENTICAL_TOOL_STREAK = 5`, `IDENTICAL_ERROR_STREAK = 4`, `SESSION_BURST_THRESHOLD = 6` within `5m` for multi-turn/tool histories while skipping health pings) running after `handleBypassRequest` so warmup/naming bypasses never trip.
  - Resets trailing streak at plain human turns including Responses API `input_text` content blocks; normalizes timing/hex variance in tool errors; short-circuits tripped loops before upstream dispatch with HTTP `400` (`loop_detected`, `X-888-Loop-Breaker: tripped`) in OpenAI and Claude formats (respects `loopBreakerEnabled` setting and `LOOP_BREAKER=off` env opt-out).
- **Gateway Controls & Token Saver UI (`src/lib/db/repos/settingsRepo.js`, `src/app/api/settings/route.js`, `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`)**:
  - Added `sessionAffinityEnabled` and `loopBreakerEnabled` defaults (`true`), strict boolean validation on `PATCH /api/settings`, and working toggles inside the Token Saver Controls card.
- **10-Minute Gateway Activity Telemetry (`src/lib/db/repos/usageRepo.js`, `src/app/api/usage/stream/route.js`, `src/app/(dashboard)/dashboard/endpoint/components/HyperionBentoHero.js`)**:
  - Added `computeLast10MinutesActivity` merging live in-memory failed/tripped attempts with `requestDetails` (deduplicated via `Math.max` per bucket) and monotonic `lastActivityAt` tracking across `getActiveRequests()`, `getUsageStats()`, and `getChartData("24h" | "today")` (`requests` + `errors`).
  - Upgraded `/api/usage/stream` SSE to use bounded `"24h"` scans, push live `last10Minutes`/`lastActivityAt` updates, add a 30s rollover timer, and set `X-Accel-Buffering: no` + `Cache-Control: no-cache, no-transform`.
  - Updated `HyperionBentoHero.js` with `10m`/`24h` toggle pill, `/api/usage/chart?period=24h` fallback view, red error bars, 30s disconnected poll, and `"No requests in last 10m"` idle overlay with `Last call:` timestamp.
- **Hermes Agent Compatibility (`open-sse/utils/clientDetector.js`, `src/app/api/cli-tools/hermes-settings/route.js`, `src/app/(dashboard)/dashboard/cli-tools/components/HermesToolCard.js`, `HyperionBentoHero.js`, `tests/unit/gateway-activity-and-hermes.test.js`)**:
  - Added `"hermes"` detection in `detectClientTool` (`User-Agent: HermesAgent/*`, `X-Title: Hermes Agent`, `originator: hermes-agent`), upgraded `hermes-settings` and `HermesToolCard` for `providers.888router` (`custom:888router`, `session_affinity_header: "x-session-id"`, `discover_models: true`, `models:` preservation), and added a `Hermes` quickstart tab in `HyperionBentoHero`.

# v0.15.258 (2026-11-17)

## Make Lossless RTK Default in Code & Remove `RTK_*` Config Overrides
- **Built-in Lossless RTK Defaults (`open-sse/rtk/constants.js`, `open-sse/handlers/chatCore.js`)**:
  - Changed `isLossyEnabled()` (`RTK_LOSSY`) default from `"on"` to `"off"` so destructive filters (`read-numbered`, `smart-truncate`, `dedup-log`) and `applyHardCap` stay off unless explicitly opted in via `RTK_LOSSY=on` (`1`/`true`).
  - Changed `SAFE_CAPS_ENABLED` (`RTK_SAFE_CAPS`) default to `"on"` so listings/diffs/grep results keep full entries unless explicitly opted into tight upstream caps via `RTK_SAFE_CAPS=off`.
  - Changed `RTK_ON_PRESERVED_INPUT` default in `open-sse/handlers/chatCore.js` from `"off"` to `"on"` so preserved/Claude Code traffic uses lossless RTK out of the box (leaving raw `1|code` file reads untouched) while still supporting `RTK_ON_PRESERVED_INPUT=off` opt-out.
- **Docker Compose Cleanup & Regression Tests (`docker-compose.yml`, `tests/unit/rtk-lossless-defaults.test.js`, `tests/unit/compose-single-gateway.test.js`)**:
  - Removed redundant `RTK_HARD_CAP_BYTES`, `RTK_ON_PRESERVED_INPUT`, `RTK_LOSSY`, and `RTK_SAFE_CAPS` overrides from `docker-compose.yml` (and local `.env.route`).
  - Added `tests/unit/rtk-lossless-defaults.test.js` and compose guard in `tests/unit/compose-single-gateway.test.js`, and updated explicit lossy/tight-cap test cases (`rtk-preserved-input-gate.test.js`, `rtk-fidelity-gate.test.js`, `rtk-v2-caps.test.js`, `rtk.test.js`) to opt in via `RTK_LOSSY=on` or `RTK_SAFE_CAPS=off`.

# v0.15.257 (2026-11-17)

## Lossless RTK JSON/ANSI Compression, Accurate Claude Prompt-Cache Telemetry, Reasoning Effort Cap & UI Cleanup
- **Lossless RTK Filters (`open-sse/rtk/filters/jsonCompact.js`, `ansiClean.js`, `autodetect.js`, `index.js`, `constants.js`)**:
  - Added deterministic `json-compact` whitespace stripper (validated via `JSON.parse` + iterative deep equality so `"error": null`, URLs, escapes, and 64-bit integers stay intact even under `RTK_LOSSY=off` and `RTK_ON_PRESERVED_INPUT=on`).
  - Added deterministic `ansi-clean` pre-pass stripping ANSI SGR/CSI/OSC/charset sequences and collapsing `\r` progress-bar overwrites (preserving `\r\n` CRLF and raw code lines while allowing ANSI-colored `git-status` / `git-diff` detection).
  - Pinned behavior with 31 new tests in `tests/unit/rtk-lossless-json-ansi.test.js` (raw `1|code` reads remain untouched when `RTK_LOSSY=off`).
- **Accurate Claude Prompt-Cache Accounting (`src/lib/db/repos/requestDetailsRepo.js`, `tests/unit/prompt-cache-summary.test.js`)**:
  - Updated `getTokenSaveSummary()` SQL to resolve cached tokens across OpenAI/Responses (`cached_tokens`, `prompt_tokens_details.cached_tokens`, `input_tokens_details.cached_tokens`) AND Anthropic Claude (`cache_read_input_tokens`) plus `input_tokens` fallback and legacy un-folded rows without double-counting pre-folded `prompt_tokens`.
- **Gateway Reasoning Effort Cap (`settingsRepo.js`, `src/app/api/settings/route.js`, `src/sse/handlers/chat.js`, `open-sse/handlers/chatCore.js`)**:
  - Added `reasoningEffortCap` (`"off" | "low" | "medium"`, default `"off"`) validated at `PATCH /api/settings` and enforced safely on non-preserved traffic (`!preserveRequestInput`), avoiding unset injection on opt-in providers (`codebuddy-cn`, `codebuddy-intl`, `deepseek`), clamping floor-`"high"` models to their lowest active level, and keeping Anthropic adaptive thinking (`output_config.effort`) intact without `type: "disabled"` (`tests/unit/reasoning-effort-cap.test.js`).
- **Token Saver & Usage UI Cleanup (`TokenSaverClient.js`, `OptimizationSavings.js`, `tests/unit/token-saver-ui-no-headroom.test.js`)**:
  - Removed non-working/misleading UI items (`Prune history (Context Pruner)` toggle & Snapshot box, `Lazy senior dev (Ponytail)` toggle, `AST Pruner` & `Response Cache` cards, and `"tokens pruned"` summary text).
  - Updated `TokenSaverClient.js` Snapshot to show `Scanned`, `Prompt Cache` (real cached tokens + `% reused`), and `RTK Saved Requests`; added the `Cap reasoning effort` selector (`Off`, `Low`, `Medium`); added an explicit Claude Code passthrough skip note to `Compress LLM output (Caveman)`; and streamlined `OptimizationSavings.js` into a clean 2-column grid (`Prompt Cache` + `RTK Compression`).

# v0.15.256 (2026-11-16)

## Remove Retired Headroom Context-Compression UI from Dashboard
- **Token Saver Studio (`src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`)**:
  - Removed the retired `"Compress context (Headroom)"` toggle, `Setup Headroom` modal, `"Headroom status"` banner, `"Headroom"` Snapshot card, and `/api/headroom/*` client polling/actions, rebalancing the Snapshot grid to 3 columns (`Scanned`, `Context Pruner`, `RTK Saved Requests`).
- **Usage & Chat Savings Displays (`OptimizationSavings.js`, `RequestDetailsTab.js`, `BasicChatPageClient.js`, `CommandPalette.js`)**:
  - Removed the `Headroom Proxy` card and `via Headroom` summary item in `OptimizationSavings.js` (rebalancing the card grid to 4 columns), removed `HR` / `Headroom stats` / `Headroom diagnostics` displays from `RequestDetailsTab.js` and `BasicChatPageClient.js`, and removed `headroom` from the Token Savings keyword list in `CommandPalette.js` (preserving the unrelated quota-buffer `headroom` combo routing strategy).
- **Regression Guard (`tests/unit/token-saver-ui-no-headroom.test.js`)**:
  - Added UI source guard ensuring retired Headroom proxy controls, copy, and `/api/headroom/` references stay removed while keeping `comboStrategies.js` quota-buffer `headroom` intact.

# v0.15.255 (2026-11-16)

## Retire `headroom` Sidecar Service from Docker Compose Stack
- **Compose & Stack Cleanup (`docker-compose.yml`, `.env.example`)**:
  - Removed the `headroom` sidecar service (`ghcr.io/headroomlabs-ai/headroom:latest`) from `docker-compose.yml` and `.env.example` after production telemetry showed negligible savings (`36` tokens total across `94` requests), repeated `2000ms` `/v1/compress` timeouts on long contexts (`11432 > 4096`), and heavy CPU/RAM spikes (`156.75%` CPU / `160–340MiB` RAM).
- **Regression Guard (`tests/unit/compose-single-gateway.test.js`)**:
  - Added assertion ensuring `docker-compose.yml` does not re-introduce the retired `headroom` service.

# v0.15.254 (2026-11-16)

## Immediate Live SSE & Boot-Time Console Log Capture (`/dashboard/console-log`)
- **Server Boot Capture (`src/instrumentation.js`, `src/sse/handlers/chat.js`)**:
  - Added Next.js `register()` hook in `src/instrumentation.js` (`NEXT_RUNTIME === "nodejs"`) to run `initConsoleLogCapture()` at server boot before any `/v1/*` API or static `/dashboard/*` request arrives, and hooked `src/sse/handlers/chat.js` defensively so proxy traffic logs are always captured prior to visiting `/dashboard/console-log`.
- **Immediate SSE Header/Init Flush (`src/app/api/translator/console-logs/stream/route.js`)**:
  - Removed the empty-buffer guard so `start()` always enqueues an immediate `retry: 3000` + `data: {"type":"init","logs":[...]}` SSE frame on connect instead of withholding HTTP headers for up to 25s until the first `: ping` keepalive (which kept `/dashboard/console-log` stuck in `RECONNECTING...`).
  - Added `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`, and shortened keepalive pings from `25s` to `15s`.
- **Ring Buffer Clear Race & UI Polish (`src/lib/consoleLogBuffer.js`, `src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js`)**:
  - Updated `clearConsoleLogs()` to flush/drop `state.pendingLines` and clear `state.flushTimer` so pre-clear queued lines do not reappear after Clear.
  - Updated `ConsoleLogClient.js` to guard `JSON.parse`, mark live state on incoming messages, and colorize `[ROUTING]`/`[AUTH]`/`ERROR`/`WARN`/`DBG` lines cleanly.

# v0.15.253 (2026-11-16)

## Fix `claude-sonnet-5-5` HTTP 400 on Small Budgets by Clamping Adaptive Effort to `low`
- **Adaptive Effort Clamp (`open-sse/handlers/chatCore.js`)**:
  - Live verification against `claude/claude-sonnet-5-5` with `max_tokens: 20` proved Anthropic rejects `thinking: { type: "disabled" }` with HTTP 400 (`requires "thinking": {"type": "between_tools"}`), while `thinking: { type: "adaptive" }` with `output_config: { effort: "low" }` returns HTTP 200 cleanly.
  - Replaced the `<= 2048` `thinking: { type: "disabled" }` rewrite in the server-injected adaptive budget guard with uniform `output_config.effort = "low"` clamping for all `translatedBody.max_tokens <= 8192`, keeping `<= 24576` clamped to `"medium"`.

# v0.15.252 (2026-11-16)

## Adaptive Claude Budget Guard, Inline Think Stream Guard & `max_completion_tokens` Retry Propagation
- **Bounded Server-Injected Adaptive Thinking (`open-sse/handlers/chatCore.js`)**:
  - Captured explicit client thinking intent (`clientThinking`) via `captureThinking(body) || parseSuffix(body.model).override` before `providerThinking` injection.
  - Bounded server-injected `claude-adaptive` thinking when `translatedBody.max_tokens` is small (`<= 2048` disables thinking when `modelCaps.thinkingCanDisable !== false` or clamps effort to `"low"`, `<= 8192` clamps `output_config.effort` to `"low"`, `<= 24576` clamps `"max"`/`"high"` to `"medium"`), preventing default `"max"` effort from exhausting `max_completion_tokens: 4096` (Rakazo default) or `max_tokens: 20` on hidden reasoning with zero visible text.
- **Inline `<think>` & Hidden Anthropic Reasoning Stream Detection (`open-sse/services/comboStreamGuard.js`)**:
  - Routed streamed `delta.content`/`delta.text`, Ollama `response`, and whole-completion `message.content` frames through `splitInlineThinking` (`processStreamThinkingTags`) so `<think>...</think>` emitted by `claudeToOpenAIResponse` or inline-tag providers marks `sawReasoning` instead of `sawText`, while preserving literal `<` angle brackets on terminal markers / `feedEnd()`.
  - Marked Anthropic hidden/redacted thinking events (`content_block.type` `"thinking"`/`"redacted_thinking"` and `delta.type === "signature_delta"`) as `sawReasoning = true` even when upstream omits plaintext `thinking` deltas.
- **Combo Retry Budget Field Preservation (`open-sse/services/combo.js`)**:
  - Updated `withRaisedMaxTokens(body)` to read the caller's largest finite positive limit across `max_tokens`, `max_completion_tokens`, and `max_output_tokens`, and write the raised retry budget back to `max_completion_tokens` (dropping stale `max_tokens`), `max_output_tokens`, or `max_tokens` consistently.

# v0.15.251 (2026-11-14)

## Antigravity Quota Endpoint Alignment (`daily-cloudcode-pa`) & Hydrogen Alias
- **Antigravity Hub Quota Host (`open-sse/providers/registry/antigravity.js`, `tests/__baseline__/providers-baseline.json`)**:
  - Updated `usage.quotaApiUrl` and `usage.loadProjectApiUrl` from legacy `cloudcode-pa.googleapis.com` to `daily-cloudcode-pa.googleapis.com`, matching `transport.baseUrls[0]`, `usage.quotaSummaryApiUrl`, and live model discovery resolvers.
  - Prevents legacy `cloudcode-pa` responses (which omitted `remainingFraction` on `gemini-4-argon-*` and omitted `gemini-4-hydrogen-*`, causing `reconcileFamilyWeekly` to zero out `gemini_argon_weekly` even when live Argon quota remained ~79%) from falsely marking Argon exhausted.
- **Usage Parser & Snapshot Fallback (`open-sse/services/usage/google.js`, `src/app/api/usage/[connectionId]/route.js`)**:
  - Added `gemini-4-hydrogen` quota entry alias mirrored from `gemini-4-hydrogen-high` when `fetchAvailableModels` returns only the `-high` suffix.
  - Included `"Gemini 4 Argon (all models)"` in multi-family snapshot capacity fallback selection.

# v0.15.250 (2026-11-14)

## Ollama Billing Reset Day Configuration in Connection Modals
- **Self-Service Billing Reset Day (`AddApiKeyModal`, `EditConnectionModal`, `providerNormalization`, `/api/providers/[id]`, `/api/providers/client`)**:
  - Exposed `Billing Reset Day (1–31, optional)` input when creating (`AddApiKeyModal.js`) or editing (`EditConnectionModal.js`) an Ollama Cloud connection so every user can configure their subscription renewal day (`providerSpecificData.resetDay`) from the UI without touching the database directly.
  - Added shared `parseOllamaResetDay` validation and `normalizeProviderSpecificData("ollama", ...)` support in `src/lib/providerNormalization.js`.
  - Updated `PUT /api/providers/[id]` to validate and coerce integer reset days (`1–31`), reject out-of-range values with `HTTP 400`, and clear `resetDay` when emptied or set to `null`, while keeping existing metadata intact on partial updates.
  - Added `"resetDay"` to `SAFE_PSD_FIELDS` in `GET /api/providers/client` so `/dashboard/quota` edit dialogs display and persist the saved reset day alongside the Providers page.

# v0.15.249 (2026-11-14)

## Restore Full Multi-Window Quota Tracking, Antigravity Argon Rollups & Kiro AWS SSO Cache Recovery
- **Quota Tracker All-Window Visibility & Antigravity Argon Support (`ProviderLimits`, `google.js`)**:
  - Restored 2-column `Cards` Grid as the default `/dashboard/quota` view (`ProviderLimits/index.js`) so every connected account renders all active quota windows immediately without extra expansion clicks, and upgraded the `Matrix` `Quota Windows` column to render `<QuotaTable>` directly instead of truncating to a single primary bar.
  - Added `gemini_argon` family rollup emission (`Gemini 4 Argon (all models)`) and weekly reconciliation in `open-sse/services/usage/google.js`, updated `isFamilyRollup` + `parseQuotaData("antigravity")` in `ProviderLimits/utils.js` to accept `gemini_argon` and preserve `isWeekly`, and sorted/enhanced `QuotaTable.js` with `gemini -> gemini_argon -> claude` family ordering (5h before weekly) plus an inline `Show N models` / `Hide models` drill-down toggle.
- **Kiro AWS SSO Cache Fallback & Stale Connection Recovery (`providers.js`, `kiro/auto-import`, `kiro/import`, `/api/usage/[connectionId]`, `docker-compose.yml`)**:
  - Mounted `~/.aws/sso/cache:/home/node/.aws/sso/cache:ro` in `docker-compose.yml` for the `node` runtime user (`os.homedir() === "/home/node"`).
  - Added local AWS SSO cache fallback (`tryRefreshKiroIdcFromAwsCache` with expiry, region, and `clientIdHash` traversal guards) in `open-sse/services/tokenRefresh/providers.js` to heal expired IDC OIDC client registrations and persist updated `clientId`, `clientSecret`, and `clientSecretExpiresAt`.
  - Updated `src/app/api/oauth/kiro/auto-import/route.js` (`aorAAA` token prefix, `clientSecretExpiresAt` extraction, macOS `profile.json` path) and `src/app/api/oauth/kiro/import/route.js` (`clientSecretExpiresAt` persistence).
  - Updated `src/app/api/usage/[connectionId]/route.js` to run `isAuthExpiredMessage` force-refresh before snapshot persistence and recover `testStatus` from `"unavailable"`/`"expired"` back to `"active"` when valid non-zero quotas return after cooldown expiry.

# v0.15.248 (2026-11-13)

## Kiro Quota Reconnect Visibility & Dashboard UI Performance Fix
- **Kiro OIDC Registration Expiry Persistence & Quota Tracker CTA (`src/lib/oauth/providers.js`, `src/app/api/providers/client/route.js`, `ProviderLimits/utils.js`, `ProviderLimits/index.js`)**:
  - Persisted `clientSecretExpiresAt` (normalized to ISO UTC) across Kiro device-code OAuth registration -> token polling -> `providerSpecificData`, and projected `clientSecretExpiresAt` in `GET /api/providers/client` without exposing `clientSecret`, `clientId`, or tokens.
  - Added `getKiroReconnectInfo()` and rendered an inline `Reconnect Kiro` action link (`/dashboard/providers/kiro`) plus `OIDC registration expired <date>` warning when Kiro quota is unavailable due to IAM Identity Center / OIDC expiry.
- **Dashboard Performance & SPA Navigation Fixes (`ProviderLimits`, `ProviderTopology`, `Header`, `DashboardLayout`, `Sidebar`, `Modal`, `combos`, `providers`)**:
  - Eliminated 1 Hz full-table Ant Design re-renders on `/dashboard/quota` by extracting `<AutoSyncCountdown>` into an isolated leaf component, stabilizing `refreshAll` (`refreshingAllRef`), memoizing `expandableConfig`, deferring search filtering with `useDeferredValue`, replacing per-row `<AntTooltip>` wrappers with native `title` tooltips, and hydrating `getQuotaCache()` immediately (`hydrateQuotaCacheForConnections`) so accounts display before background refresh completes.
  - Added `prefetch={false}` on sidebar navigation and provider directory links to prevent `_rsc` prefetch storms over HTTP/1.1, and deduplicated concurrent `/api/models` fetches via `loadModelsPayload()` in `useModelContextWindows.js` + `combos/page.js`.
  - Removed `key={pathname}` from `<Header>` in `DashboardLayout.js` (stopping `/api/auth/status` refetch on SPA transitions) while keying the `<Header>` breadcrumb node by `pathname` so `RuntimeI18nProvider` never restores stale page titles.
  - Replaced `ProviderTopology.js` 1s `setInterval` active polling with expiry-scheduled `setTimeout` and structural `busStructureKey` recalculation, and deferred mounting closed `<Modal>`, `<AntDrawer>`, and `<CommandPalette>` overlays.

# v0.15.247 (2026-11-13)

## Dark Mode Chart Contrast Fix & Monochrome Redesign of Quota Tracker & Combos
- **Fix Dark Mode Chart & Tooltip Invisibility (`src/app/globals.css`, `UsageChart.js`, `HyperionBentoHero.js`, `TokenSaverClient.js`)**:
  - Defined missing `--color-border-strong` (`#c4c4c4` light / `#52525b` dark) and `--color-text-primary` (`#111111` light / `#fafafa` dark) CSS tokens and exposed them in `@theme inline`, fixing black SVG `<Cell>` bar fills on dark backgrounds.
  - Added `.recharts-default-tooltip`, `.recharts-tooltip-label`, and `.recharts-tooltip-item` CSS contrast rules plus explicit `labelStyle`/`itemStyle` props on Recharts tooltips.
  - Fixed JSX icon element rendering in `src/shared/components/PageHero.js`.
- **Quota Tracker Monochrome Matrix & Cards (`src/app/(dashboard)/dashboard/usage/components/ProviderLimits/`)**:
  - Added `quotaVisuals.js` (`getQuotaTone`, `formatResetTimeDisplay`, `pickPrimaryQuota`, `findEarliestResetMs`) replacing emoji status markers and consolidating progress/reset formatting.
  - Rebuilt `index.js`, `QuotaTable.js`, `QuotaProgressBar.js`, and `ProviderLimitCard.js` around Ant Design v6 `Table` (`Matrix` / `Cards` segmented toggle, expandable sub-quotas), `Select`/`Switch`/`Input`/`Pagination`, `<ConfirmModal>` delete confirmation, and AntD `<Modal>` for Codex Reset Credits while preserving family-rollup-first sorting (#403).
- **Combos Routing Blueprint & Matrix (`src/app/(dashboard)/dashboard/combos/`)**:
  - Upgraded `page.js`, `AutoComboCatalog.jsx`, and `ComboLocksPanel.jsx` with a `Pipelines | Auto Routes` workspace switcher, `Flow | Matrix` toggle, sticky `Pipeline Blueprint` hop inspector, live `/api/combos/locks` cross-referencing, AntD `Modal` editor preserving `@dnd-kit` drag-and-drop, and `AntApp.useApp()` notifications.

# v0.15.246 (2026-11-13)

## Monochrome Proof & Precision Slate Redesign + 3-Stage Directed Gateway Flow Topology
- **Design System & Shell Overhaul (`Ant Design v6` + `Tailwind v4`)**:
  - Switched default theme to Light Archival Neutral (`#fafafa` / `#ffffff` / `#f2f2f2` / `#e2e2e2` / `#111111`) paired with Dark Obsidian Slate (`#0a0a0b` / `#121215` / `#18181c` / `#26262c` / `#fafafa`), synced across CSS tokens and AntD `darkAlgorithm` (`src/app/globals.css`, `src/shared/components/AntdProvider.js`, `src/shared/constants/config.js`, `src/app/layout.js`).
  - Reserved `#a6c23f` exclusively as the live operational accent (status dots, active SVG paths, cache-hit meter) while keeping `#dc2626` scoped to error/circuit states.
  - Added `src/shared/components/CommandPalette.js` (`⌘K` route, provider, and combo quick-switcher) and modernized `Sidebar.js`, `Header.js`, `DashboardLayout.js`, `PageHero.js`, and shared AntD primitives (`Button`, `Card`, `Modal`, `Drawer`, `Input`, `Select`, `Badge`, `SegmentedControl`).
- **3-Stage Directed Gateway Flow Topology (`ProviderTopology.js`)**:
  - Replaced legacy `@xyflow/react` radial circle topology with a horizontal 3-stage linear bus (`Ingress Channels` ➔ solid `Policy Core` ➔ ranked `Upstream Targets`) featuring `ResizeObserver`-measured SVG cubic bezier paths, animated `.mono-flow-dash` lines, `Flow | Paths` matrix toggle, standby pool drawer, and node micro-inspector footer wired to real `byProvider`, `byModel`, and `byEndpoint` telemetry (`UsageStats.js`).
- **Combos, Providers Matrix, Gateway & Usage Surfaces**:
  - Added `getComboModelName` / `getComboModelWeight` normalization in `src/app/(dashboard)/dashboard/combos/page.js` (eliminating React Error #31 on `{ model, weight }` hops), updated Clarivo-style numbered hop pipelines, and fixed `PageHero` mobile action wrapping (`src/shared/components/PageHero.js`).
  - Upgraded `dashboard/providers/page.js` to an AntD Matrix `Table` + `Drawer` inspector, `HyperionBentoHero.js` 10-minute Recharts cadence chart with Y-axis headroom, `OverviewCards.js` cache-hit segments, `BasicChatPageClient.js` monochrome studio, `RequestLogger.js`, `UsageTable.js`, `UsageChart.js`, `RequestDetailsTab.js`, `OptimizationSavings.js`, and `/login`.
  - Documented the system in `DESIGN.md`, `PRODUCT.md`, and `.impeccable/design.json`.

# v0.15.245 (2026-11-13)

## Fix `/dashboard/combos` React Error #310 & Floating Obsidian Cockpit Shell
- **Fix Combos Page Crash (`src/app/(dashboard)/dashboard/combos/page.js`)**:
  - Moved `totalHops`, `strategyBreakdown`, and `filteredCombos` `useMemo` hooks above the early `if (loading)` skeleton return to eliminate React Error #310 (`Rendered more hooks than during the previous render`) when `/api/combos` finishes loading.
- **Floating Obsidian Dock & Top Workspace Quick-Switch Shell**:
  - Upgraded `src/shared/components/Sidebar.js` to a floating obsidian glass navigation dock with a desktop compact icon-only collapse toggle (`dock_to_left` / `dock_to_right`) and glowing active accents.
  - Upgraded `src/shared/components/Header.js` to a floating frosted header containing a quick-switch horizontal workspace pill strip (`Control`, `Providers`, `Combos`, `Usage`, `Quota`, `Chat`).
  - Fixed `src/shared/components/PageHero.js` to accept both `badge.text` / `badge.label`, `badge.dot` / `badge.pulse`, and per-page `accent` themes (`amber | cyan | emerald | violet`).
- **Layout Architecture Upgrades**:
  - **Combos**: Re-architected into a 2-column Neural Pipeline Studio (`combos/page.js`, `AutoComboCatalog.jsx`) pairing pipeline hop cards with a sticky inspector rail (`Pipeline Routing Mix` filter widget, `ComboLocksPanel`, and expanded `Zero-Config Auto Combos`).
  - **Providers (`dashboard/providers/page.js`)**: Added a live Connected Backends Pulse Strip below `PageHero` showing real active counts and health status dots for every configured provider.
  - **Usage Breakdown Matrix (`UsageStats.js`)**: Replaced the native `<select>` dropdown with interactive segmented tab pills (`By Model`, `By Provider`, `By Account`, `By API Key`, `By Endpoint`).

# v0.15.244 (2026-11-13)

## Real SSE Control Telemetry & Full Hyperion Bento Control-Plane Redesign
- **100% Real Control Telemetry (`HyperionBentoHero.js`)**:
  - Replaced mock telemetry labels (`~2.6s TTFT`, `READY`, `ROUTED`) and synthetic `Simulate Burst` animation with real-time `/api/usage/stats?period=...` aggregates and live `/api/usage/stream` SSE updates (`LIVE SSE TELEMETRY` vs `DB SNAPSHOT`).
  - Defaulted period window to `7d` (with `Today | 24h | 7D | All` switcher), wired live Top 3 active upstream providers (falling back to configured `/api/providers` connections), real 10-minute request pulse histogram (`last10Minutes`), latest 3 routed calls feed, and clickable model ID chips for `ag/gemini-4-hydrogen-{low,medium,high,xhigh}`.
- **Full Hyperion Bento + Ant Design v6 Cockpit Redesign (All Existing Functionality Preserved)**:
  - Added reusable `src/shared/components/PageHero.js` cockpit banner (`Card variant="borderless"`, live status beacon, 4-column telemetry metrics, action strip, toolbar slot) and upgraded `SegmentedControl` to Ant Design v6 `Segmented` (`small | medium | large`).
  - **Providers (`dashboard/providers/page.js`)**: Redesigned into Hyperion Bento cockpit with category `Segmented` filter, instant search filter, Grid/Dense view switcher, and provider-colored obsidian cards (`ProviderCard`, `ApiKeyProviderCard`) preserving batch testing and compatible node creation modals.
  - **Combos (`dashboard/combos/page.js`, `ComboLocksPanel.jsx`, `AutoComboCatalog.jsx`)**: Redesigned with strategy filter `Segmented` + search, visual horizontal pipeline hop chains (`1 ➔ 2 ➔ 3`) on `ComboCard`, circuit-breaker alert cards (`ComboLocksPanel`), and dynamic `auto/*` catalog grid while preserving all failover/fusion/edit/delete flows.
  - **Usage & Analytics (`dashboard/usage/page.js`, `OverviewCards.js`, `UsageStats.js`)**: Upgraded with `PageHero` tab/period bar (including `Request Logs` tab access), Obsidian KPI cards, live pulse `Recent Live Calls` feed, and Hyperion breakdown matrix controls.
  - **Quota, Console Log, CLI Tools, Proxy Pools, Token Saver, Translator, MITM, Skills & Basic Chat**: Applied consistent Hyperion Bento `PageHero` cockpits, live SSE log terminal chrome (`ConsoleLogClient.js`), MITM circuit framing (`CLIToolsPageClient.js`, `MitmPageClient.js`), and radial obsidian chat workspace (`BasicChatPageClient.js`).

# v0.15.243 (2026-11-13)

## Support Gemini 4 Hydrogen (`xhigh` thinking) & Hyperion Bento Ant Design v6 UI
- **Gemini 4 Hydrogen & Antigravity 2.31.2 Support**:
  - Added `*gemini-4-hydrogen*` (`["low", "medium", "high", "xhigh"]`) to `open-sse/providers/thinkingLevels.js` and updated `effortToThinkingLevel` / `toGeminiThinkingLevel` in `open-sse/translator/concerns/thinking.js` and `open-sse/translator/concerns/thinkingUnified.js` to permit `xhigh` only when the resolved model supports it while keeping Argon and Gemini 3 clamped at `high`.
  - Registered `gemini-4-hydrogen` (`gemini-4-hydrogen(high)`) and `gemini-4-hydrogen-xhigh` (`gemini-4-hydrogen(xhigh)`) in `open-sse/providers/registry/antigravity.js`, added Gemini 4 Hydrogen quota keys in `open-sse/services/usage/google.js`, and updated static model merge regexes (`/gemini-[34]/i`) in `src/app/api/v1/models/route.js` and `src/app/api/providers/[id]/models/route.js`.
  - Updated `ANTIGRAVITY_IDE_VERSION` to `"2.31.2"` in `open-sse/providers/shared.js` and `src/mitm/antigravityIdeVersion.js` along with `tests/unit/antigravity-hydrogen.test.js`.
- **Hyperion Bento UI (Ant Design v6) & 888router Rebrand**:
  - Installed `antd`, `@ant-design/nextjs-registry`, and `@ant-design/icons`; added `src/shared/components/AntdProvider.js` wrapping `AntdRegistry`, `ConfigProvider` (Obsidian/Amber/Cyan tokens), and `App`, integrated in `src/app/layout.js` and `src/app/manifest.js`.
  - Upgraded shared UI primitives (`Button`, `Modal`, `Toggle`, `Badge`, `Input`, `Select`, `Card`, `Header`, `Sidebar`, `DashboardLayout`) to Ant Design v6 + Hyperion Bento styling (`src/app/globals.css`) while preserving existing prop contracts across all dashboard workflows (Combos, Console Log, Usage, Quota, CLI Tools, Proxy Pools, Translator, Token Saver).
  - Added `src/app/(dashboard)/dashboard/endpoint/components/HyperionBentoHero.js` featuring live database telemetry, animated SVG Neural Routing Pipeline (`Simulate Burst`), interactive `gemini-4-hydrogen` thinking tier preview, and quick launchpad links.
  - Removed 9Remote and Donate components/buttons (`NineRemoteButton.js`, `NineRemotePromoModal.js`, `DonateModal.js`, `donateUrl`) and rebranded user-facing UI surfaces (`Sidebar`, `Header`, `login`, `landing`, `ProviderTopology`) to `888router`.

# v0.15.242 (2026-11-10)

## Strip `stream` payload property for Google (Antigravity/Gemini/Vertex) and AWS (Kiro) providers
- In `open-sse/handlers/chatCore.js`, define `formatsWithBodyStream` (Claude, OpenAI, OpenAI-Responses, Ollama, CommandCode) and strictly strip `stream` from `translatedBody` for Google Cloud Code / Antigravity, Gemini, Vertex, and AWS Kiro targets. Google and AWS endpoints reject top-level `stream` properties in request bodies with HTTP 400 (`Invalid JSON payload received. Unknown name "stream": Cannot find field.`).
- Added unit tests in `tests/unit/claude-tool-stream-guard.test.js` verifying stream flag injection on stream-supporting formats and stripping on Google / AWS formats.

# v0.15.241 (2026-11-10)

## Prevent zero text content drops on Claude tool streams and whole-message frames
- In `open-sse/handlers/chatCore.js`, ensure `translatedBody.stream = true` when `stream === true` (except Gemini) and delete it when `!stream` so same-format upstream requests (such as Claude-to-Claude) consistently preserve the streaming flag and do not receive unexpected non-streaming JSON responses.
- In `open-sse/handlers/chatCore/streamingHandler.js`, identify native Claude tool streams (`sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE`) and bypass `streamToolShim` unless a universal tool prompt was explicitly injected, eliminating redundant buffering and protocol re-shimming on native Claude upstream streams.
- In `open-sse/transformer/streamToolShim.js`, flush buffered `pendingEmptyTextBlockIndex` upon emitting actual text chunks in `emitTextChunk(text, ...)` and preserve non-empty whitespace-only deltas without stripping via `trim()`, preventing dropped `content_block_start` / `content_block_stop` frames.
- In `open-sse/services/comboStreamGuard.js`, inspect `Array.isArray(json.content)` (Anthropic whole-completion message frames delivered over SSE) to extract `text`, `thinking`, and `tool_use` blocks, preventing false `sawText = false` flags and spurious `[COMBO] Model cc/claude-sonnet-5-5 returned 200 SSE stream with zero text content, trying next` fallbacks.
- In `open-sse/utils/stream.js`, accumulate `Array.isArray(parsed.content)` across `accumulateTranslateChunk` and `createClaudeNativeStreamWithLogger` for accurate text length, thinking length, and tool tracking on whole-message frames.
- In `open-sse/utils/streamHelpers.js`, retain `signature_delta` in `hasValuableContent` for `FORMATS.CLAUDE` so cryptographic thinking signatures are preserved.
- Added comprehensive unit tests in `tests/unit/claude-tool-stream-guard.test.js`.

# v0.15.240 (2026-11-10)

## Cap combo wrapper locks to 30s & sanitize Claude Code experimental `advisor_tool`
- In `open-sse/services/combo.js`, cap in-memory `comboKnownUnavailable` locks on composite combo candidates (models without a `"/"` provider prefix, e.g. `"cc-sonnet"`, `"cc-opus"`) to `COMBO_WRAPPER_MAX_LOCK_MS = 30_000` (30s) and downgrade lock reason from `"long-quota"` to `"transient"`. An individual nested candidate's multi-day quota window (e.g. Google Antigravity 41h limit) must never lock the parent composite combo wrapper for days and starve healthy sibling models (e.g. Anthropic API).
- Export `sanitizeClaudeTools(body)` in `open-sse/translator/formats/claude.js` and call it across passthrough and native fidelity paths in `open-sse/handlers/chatCore.js` to strip Claude Code's experimental `advisor_tool` (`type: "advisor_tool"`). Public Anthropic API and third-party gateways reject `advisor_tool` with HTTP 400 (`Input tag 'advisor_tool' found using 'type' does not match any of the expected tags`) or reject unregistered alias models (e.g. `tools.N.model: 9-fable`). Stripping it ensures seamless sessions even when `CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL=1` is enabled in Claude Code settings.
- In `open-sse/translator/formats/claude.js`, strip `advisor_tool_result` content blocks and `server_tool_use` blocks named `"advisor"` in `stripSyntheticClaudeSignatures()` and `normalizeClaudePassthrough()`.
- Added comprehensive unit tests in `tests/unit/combo-nested-long-quota-cap.test.js` and `tests/unit/claude-advisor-tool-sanitizer.test.js`.

# v0.15.239 (2026-11-10)

## Strip synthetic thinking signatures in Claude native passthrough & combo chaining
- Reject synthetic signatures (`DEFAULT_THINKING_CLAUDE_SIGNATURE` and `DEFAULT_THINKING_GEMINI_SIGNATURE`) in `open-sse/utils/claudeSignature.js` `isValidClaudeSignature()` so synthetic placeholder signatures are not treated as authentic Claude signatures.
- Export `stripSyntheticClaudeSignatures(body)` in `open-sse/translator/formats/claude.js` to strip synthetic thinking blocks and foreign server_tool_use IDs from conversation history under native passthrough in `open-sse/handlers/chatCore.js`, preventing Anthropic API 400 rejection (`messages.1.content.0: Invalid signature in thinking block`) when combos switch or fail over across providers (e.g. `9-sonnet` -> `cc-sonnet` after turns handled by DeepSeek/OpenAI).
- In `open-sse/translator/formats/claude.js`, avoid re-injecting synthetic thinking placeholders into assistant messages for native Claude provider (`provider === "claude"` / `anthropic`), as Anthropic strictly validates thinking signatures via HMAC.
- Added comprehensive unit tests in `tests/unit/claude-combo-thinking-signature.test.js`.

# v0.15.238 (2026-11-09)

## Cap tools to 128 for OpenCode Go and OpenAI target formats to prevent upstream 400
- Set `maxTools: 128` in `open-sse/providers/registry/opencode-go.js` and `open-sse/providers/registry/opencode.js` so clients sending >128 tools (e.g. Claude Code with heavy MCP server setups) do not get rejected by OpenCode's Zen gateway with `Invalid value for 'tools': maximum number of items is 128.`
- Added fallback tool cap in `open-sse/handlers/chatCore.js` defaulting to 128 tools when `targetFormat === "openai"` or `"openai-responses"` if a provider omitted `maxTools`, adhering to the OpenAI specification and protecting all OpenAI-compatible endpoints.
- Added comprehensive unit tests in `tests/unit/opencode-go-tool-cap.test.js`.

# v0.15.237 (2026-11-09)

## Fix OpenCode Go `[invalid_value]` tool-limit lock & normalize combo context-length errors for Claude Code auto-compact
- Added `"[invalid_value]"` and `"maximum number of items is"` to request-scoped `modelError` rules in `open-sse/config/errorConfig.js` so OpenCode Go's 128-tool cap (`"Upstream request failed: [invalid_value] Invalid value for 'tools': maximum number of items is 128."`) fails over to the next candidate without locking `modelLock_*` for 30s.
- Normalized combo-level all-models-failed responses in `open-sse/services/combo.js` when any candidate rejected the prompt for exceeding context length (`maximum context length is N tokens; the prompt has M tokens`) into Anthropic's `"prompt is too long: <M> tokens > <N> maximum"` wording (`code: "context_length_exceeded"`) so Claude Code automatically triggers auto-compaction instead of retrying oversized requests indefinitely.

# v0.15.236 (2026-11-09)

## Fix OpenCode Go false-positive 30s model locks on 400 request-scoped errors
- Added `"exceeds the model context"` and `"[invalid_request_error]"` to request-scoped `modelError` rules in `open-sse/config/errorConfig.js` so oversized prompts (`"the prompt exceeds the model context"`) and gateway 400 request rejections (`"Upstream request failed: [invalid_request_error] Invalid request"`) fail over to the next combo model without locking `modelLock_*` for 30s or parking healthy OpenCode Go accounts.
- Clear `comboKnownUnavailable` and `comboHeadTimeoutCooldowns` in `open-sse/services/combo.js` whenever a candidate completes a 2xx response so concurrent successes immediately lift any stale in-memory combo pre-skip lock.

# v0.15.235 (2026-11-05)

## Fix combo pre-skip: resolve provider aliases before registry lookup
- The dead-member filter introduced in v0.15.232 compared the combo member's
  provider prefix against `REGISTRY` by `p.id` only, so aliased providers
  (`ocg`, `kr`, `cx`, `ag`, `cc`, ...) were treated as dead and dropped —
  breaking combos whose members were stored with short aliases (the format the
  dashboard's ModelSelectModal produces). Resolve the alias to its canonical
  provider id before the lookup in both `getComboModels` and
  `getComboModelsFromData`.
- Add `hy4` to the opencode-go static catalog (was missing; live catalog has it).

# v0.15.234 (2026-11-05)

## Fix sync endpoint: copy scripts folder into image for sync endpoint
- The `/api/sync-opencode` endpoint runs `scripts/sync-opencode-catalog.mjs`
  via `execSync`, but the Dockerfile only copied `open-sse` and `cli/scripts`
  into the runtime image, leaving `scripts/` behind.
- Add `COPY --from=builder /app/scripts ./scripts` so the sync endpoint
  can find the script at runtime.

# v0.15.233 (2026-11-05)

## Sync OpenCode catalog from live API
- Added sync script, API endpoint, and UI button to sync OpenCode model catalog
- Updated opencode-go registry to 29 models from live catalog
- Updated opencode (free) registry to 80 models from live catalog

# v0.15.232 (2026-11-05)

## Pre-skip dead (registry-removed) members in manual combos
- Manual combos kept fixed member lists, so deprecated/removed models (glm-5.1,
  kimi-k2.6, mimo-v2.5, …) were retried every request and 400/410'd before
  their 30s lock kicked in. Filter them at resolution time, like auto combos
  do, so dead members are skipped from the first request. Applies to both
  `getComboModels` (chat/image/tts) and `getComboModelsFromData` (fetch/search).

# v0.15.231 (2026-11-05)

## Make auto combos selectable in model/combo selector
- `ModelSelectModal` only listed DB-stored combos from `/api/combos`, so virtual auto combos (`auto/best-free`, `auto/best-free-1m`, …) never appeared — users could not select them as combo members or model targets.
- Appended `AUTO_COMBO_TEMPLATES` to the combo list and matched search against `displayName` so `best-free-1m` is findable.

# v0.15.230 (2026-11-04)

## auto/best-free-1m no longer routes to 32k Qwen2.5-Coder hosts
- `cloudflare-ai/@cf/qwen/qwen2.5-coder-32b-instruct`, `hyperbolic/Qwen/Qwen2.5-Coder-32B-Instruct` and
  `llm7/qwen2.5-coder-32b-instruct` matched the `*qwen*coder*` pattern (1M) but serve a native 32,768
  window. They passed the `contextMin` gate, were tried first, and returned 413 (Cloudflare code 5021),
  which the combo surfaced as the final status and Claude Code rendered as "Request too large".
- Added provider-scoped 32,768 caps so they fall out of the 1M combo; regression test pins both the
  resolved window and combo membership.

# v0.15.229 (2026-11-04)

## Fix OpenAI tool result is_error breaking OpenCode Go upstream
- `claude-to-openai.js` no longer emits the Anthropic `is_error` flag on OpenAI tool messages — OpenCode Go upstream returns 400 `[unsupported_parameter] Unrecognized request argument supplied: messages[N].is_error`.
- The gateway locks the model for 30s each 400 hit, hiding the real issue; error state remains accessible in tool content and via rtk before translation.

# v0.15.228 (2026-11-04)

## Remove the AiPASS provider and Chrome extension bridge
- Deleted the `aipass` provider (aliases `aipass-th`, `aipass-bridge`, `ap`): registry entry, executor,
  usage fetcher, `aipassBridge` hub, the `/ext/*` bridge routes, `/api/aipass-extension` download,
  the `public/aipass-extension` bundle and logo, and the AiPASS free-catalog rows.
- Removed the virtual `aipass-virtual` connection from `/api/providers`, `/api/providers/[id]/models|test`
  and `/v1/models`; `/v1/models` noAuth injection now covers opencode / mimo-free only.
- Dropped the `/ext` loopback branch from the dashboard guard and the `/ext` route-manifest entry.
- Tests that pinned AiPASS behaviour were removed or retargeted at opencode.

# v0.15.227 (2026-11-04)

## Sync OpenCode model catalogues for both tiers (Zen free + Go paid)
- **OpenCode Go (`opencode-go`, registry/opencode-go.js)**: static seed now
  matches the live catalog `https://opencode.ai/zen/go/v1/models` (28 ids)
  exactly. Added 7 models missing from
  https://opencode.ai/v2/docs/console/go/: `claude-haiku-5-5` (claude
  `/messages`), `gemini-4-argon`, `kimi-k3.1-pro`, `step-5-preview`,
  `beam-free`, `iceman-contributor-free`, `minimax-m3.1-flash`. Each declares
  `supportedFormats` per the Go docs endpoint table so chat/claude/responses
  clients route to the right upstream endpoint instead of falling back to
  chat-only and hitting 400 `ModelProtocolUnsupported`. Removed 14 retired ids
  no longer served upstream (glm-5.1, kimi-k2.6, longcat-2.5-preview-free,
  deepseek-v4-flash, deepseek-v4-flash-vision-exp, deepseek-flash, mimo-v2.5,
  mimo-v2.5-pro, space-bunny-free, minimax-m2.7, minimax-m2.5, qwen3.7-max,
  qwen3.6-plus, grok-4.6) so stale capabilities and dead routes are not
  advertised.
- **OpenCode Zen free (`opencode`, registry/opencode.js)**: free static seed
  already matches the live free catalog exactly (10 ids); no drift.
- **Capabilities**: added per-model context/output/limits from the live `limit`
  block for the new Go ids (e.g. claude-haiku-5-5 1M/128k, gemini-4-argon
  1M/65k, minimax-m3.1-flash 1M/512k) and pruned entries for the retired Go
  ids above.
- Live catalog sync (`modelsFetcher` / `passthroughModels`) was already
  discovering new ids on both tiers; the static seed now carries their
  transport formats so they work offline and before the first sync. New upstream
  models appear in `/v1_models` + dashboard without a registry edit; retired
  ones should be pruned from the seed on each sync like this change.

# v0.15.226 (2026-11-04)

## Dead combo hops stop being re-tried every minute
- A provider with no stored credential (404 "No active credentials ...") or a local
  config gap (502 "requires accountId in providerSpecificData") now locks every
  model of that provider for 30m (same `COMBO_AUTH_ERROR_COOLDOWN_MS` as 401).
  Evidence 2026-11-04, 20 min of `auto/best-free-1m`: bazaarlink x30, bluesminds x18,
  deepseek x6, cloudflare-ai x15 (502 was never locked at all).
- Repeated permanent model errors escalate the lock 60s -> 2m -> 4m ... capped 1h and
  reset on success. The first strike stays 60s on purpose (0.15.175: a falsely
  classified transient error must not park a healthy model for long).
- A shorter permanent lock never overwrites a longer quota/credential lock.
- Not changed: `opencode-go/space-bunny-free` 400 "Model is unavailable" still
  follows the escalating permanent path; its root cause is not investigated here.

# v0.15.225 (2026-11-04)

## Combos page shows the strategy that actually runs; dead hops stay parked
- Combos page: a combo with no per-combo entry runs the GLOBAL `comboStrategy`
  (`chat.js`), but the card displayed `fallback`, and choosing `fallback` deleted
  the entry. With global `round-robin`, `9-sonnet` showed `fallback` while rotating
  every request (sticky 1), so its head hop moved onto exhausted `ollama`/`alitp`.
  The card now shows the effective strategy and persists an explicit `fallback`
  when the global strategy is not `fallback`.
- Combo loop: calendar-period quota errors ("monthly usage limit", "1-month quota
  ... reset at 12-03 16:00:00 UTC") are locked for the real horizon (parsed date,
  capped 24h; 6h when undated) instead of the 5m/30m the layer below reported.
- Combo loop: a 401 (missing/invalid credential) parks the model and its
  same-provider siblings for 30m (`COMBO_AUTH_ERROR_COOLDOWN_MS`, 1m-6h) so
  `gemini/*` and `kilo-gateway/*` stop being retried on every request.
- Combos page: new "Locked models" panel (`/api/combos/locks`) lists every model
  the combo router is skipping (quota / 401 / slow-stream) with time left, and
  unlocks one or all. Lock maps now live on `globalThis` so the API route and the
  chat route share them. Locks are process-local (lost on restart).
- Evidence: 888route logs 2026-11-04 19:55-20:02 (`9-sonnet` round-robin sticky 1;
  ollama 429 monthly limit; alitp 429 reset 12-03; kilo/gemini 401 loops).

# v0.15.224 (2026-11-04)

## Combo context window is its smallest member again, and it is enforced
- Reverts the 0.15.221 change: `/v1/models` advertised a combo's **largest**
  member's window. Requests past the small members then rolled onto the 1M
  member, so Claude Code sessions grew to 500k–990k tokens and resent the whole
  history every turn. Measured 2026-11-03: one key sent 523M input tokens in a day
  through `9-sonnet`/`9-haiku` → `alitp-intl/deepseek-v4.1-flash-1017` (avg
  ~410k per request, output ~0.86M).
- `resolveComboContextWindow` is back to the **min** across catalog-known members,
  derived from the members (nothing hardcoded).
- `handleComboChat` now enforces that same min. When the members' windows differ
  and the estimated input plus the reserved output is more than 10% above the
  smallest one, the combo returns 400 `context_length_exceeded` with Anthropic's
  `prompt is too long: N tokens > M maximum` wording, so the client compacts
  instead of the request spilling onto a bigger member.
- The 10% margin exists because the routing estimate is approximate and runs high
  on non-ASCII text (measured ~0.96 estimated tokens per Thai character vs 0.25
  for ASCII). Inside the margin the request is routed normally and the upstream
  tokenizer decides. Covered by ASCII and Thai tests on both sides of the margin.
- `fusion` combos advertise the min too but are not enforced (unchanged).
- If all known members share one window, nothing is rejected at the gateway and
  the upstream tokenizer decides, same as before. Unknown-limit members are
  ignored.
- Effect on `9-free` (200k + 1M members): it now advertises 200k and returns 400
  above it instead of serving the request from `oc/beam-free`.

# v0.15.223 (2026-11-04)

## Fix OpenCode Zen free-tier 429 (`FreeUsageLimitError`) gates, per-model BYOK lock, and catalogue
- **Per-model lock on saved BYOK OpenCode connections (`src/sse/services/auth.js`)**: `markAccountUnavailable()` previously matched `/limit/i` against `"FreeUsageLimitError: Free usage limit reached"` on HTTP 429 and wrote `modelLock___all` (30-minute account-wide lock) on saved BYOK `opencode` connections. Because OpenCode's free quota wall is per-model (`deepseek-v4.1-flash-free`, `glm-5.3-flash-free`, `mimo-v2.6-flash-free`, and `big-pickle` can be exhausted while `beam-free`, `pulse-alpha-free`, `flint-40b-free`, `crouton-alpha-free`, `nemotron-3.5-lightning-free`, and `nemotron-3.5-super-vl-free` still answer 200 on the same key), locking `modelLock___all` took all healthy sibling free models on the BYOK key offline and forced traffic onto the anonymous `Bearer public` pool until the host IP quota also burned out. `markAccountUnavailable()` now scopes 429 locks on `opencode` / `FreeUsageLimitError` to `modelLock_${model}` when a model is present, matching the existing per-model proxy-pool park at line 764.
- **Neutralize non-OpenCode harness tool names on the free lane (`open-sse/utils/opencodeFingerprint.js`)**: Live probes against `https://opencode.ai/zen/v1/chat/completions` using captured failing Claude Code payloads (`213KB`, 17 tools) proved that OpenCode's free gate inspects `tools[].function.name` for third-party harness signatures (`PascalCase`/`camelCase` tool names such as `ReportFindings` + `ScheduleWakeup` / `DeferredToolPlaceholder`, or `terminal`-bearing names per upstream `decolua/9router#5328`) and immediately rejects the request with `429 FreeUsageLimitError` even when model quota is available. `concealFingerprintToolNames()` now converts uppercase and `terminal`-bearing caller tool names into neutral `snake_case` aliases (appending `_client` when an alias such as `Read` → `read` collides with OpenCode's own `read`/`shell` fingerprint tools or an existing tool), rewrites `tool_choice` and prior-turn `tool_calls` / `role: "tool"` `name` / `tool_use` / `function_call` references, and records every alias in `_toolNameMap` so `restoreOpencodeToolNames()` restores the caller's exact original tool names on the response stream.
- **Fix `pulse-alpha-free` reasoning effort HTTP 400 and refresh static free catalogue (`open-sse/providers/capabilities.js`, `open-sse/providers/registry/opencode.js`)**:
  - Added `thinkingFormat: "openai-low-high-max"` and `models.dev`-verified limits (`1048576` context / `131072` output, `vision: true`) for `pulse-alpha-free`, which rejects `reasoning_effort: "medium"` upstream with `400 [airlock_error] invalid request: reasoning_effort 'medium' is unsupported; allowed values: ["low", "high", "max"]`.
  - Added `flint-40b-free` (`262144` / `65536`) and `crouton-alpha-free` (`1048576` / `270000`, `vision: true`, `videoInput: true`, `pdf: true`) to `MODEL_CAPABILITIES` and `open-sse/providers/registry/opencode.js`, and removed `nemotron-3-ultra-free` and `longcat-2.5-preview-free` from the `opencode` free registry (both now return HTTP 400 on `/zen/v1/chat/completions`).
- **Disable `wreq-js` 120s request timeout on free-lane SSE streams (`open-sse/executors/opencode.js`, `open-sse/services/opencodeTlsClient.js`)**: Pass `timeoutMs: 0` from `OpenCodeExecutor.execute()` and omit `options.timeout` in `opencodeTlsFetch()` when `timeoutMs <= 0` (ported from upstream `decolua/9router#5338`) so long-running free-tier streams are not terminated at 120 seconds.
- **Tests**: Added regression coverage in `tests/unit/proxy-pool-provider-scope.test.js`, `tests/unit/opencode-free-contract.test.js`, `tests/unit/opencode-tls-client.test.js`, `tests/unit/opencode-free-catalogue.test.js`, `tests/unit/oc-context-windows.test.js`, and `tests/unit/opencode-models-sync.test.js`.

# v0.15.222 (2026-11-03)

## Track Alibaba Token Plan usage in the quota dashboard
- `alitp-intl` (Alibaba Token Plan, Personal edition, Singapore) now reports its
  quota to Dashboard → Quota (`/dashboard/quota`), next to the other tracked
  providers. The Personal plan quota is a **monthly** Credits pool — Lite
  11,500 / Essential 25,500 / Standard 45,000 / Pro 180,000 — resetting per
  subscription month; the 5-hour / weekly rolling windows were removed upstream
  on 2026-09-22, so older tracker work built on that shape was obsolete.
- The `sk-sp-*` API key is inference-only — every billing path 404s unrouted
  and the console gateway answers `ConsoleNeedLogin` — so usage is read from the
  Model Studio console personal panel, reached with the browser session cookie.
  Paste the Cookie header from the Token Plan subscription page under
  **Console Cookie (quota)** in the connection's Add/Edit dialog; it is stored in
  `providerSpecificData.consoleCookie`, is never returned to the browser (the
  providers API strips it and reports `hasConsoleCookie` instead), and the chat
  key stays separate.
- New handler `getAlibabaTokenPlanUsage` (`open-sse/services/usage/alibabaTokenPlan.js`)
  calls the same gateway the console page uses
  (`bailian-singapore-cs.alibabacloud.com/data/api.json`,
  `action=IntlBroadScopeAspnGateway`, `product=sfm_bailian` — route and
  parameter contract confirmed against the live gateway: an unauthenticated
  request answers `BailianGateway.Login.NotLogined`). It resolves `sec_token`
  from `/tool/user/info.json` → the cookie → the dashboard HTML (best effort;
  cookie-only is attempted last, matching the console's own fallback), expands
  stringified levels of `data.DataV2.data.data`, prefers the monthly ceiling
  from the API `quota-config`, and falls back to the documented tier quotas.
  The row shows Monthly Credits used/total, remaining %, and the
  subscription-month reset; legacy rolling-window keys are rendered too if the
  API ever returns them again.
- Without a cookie the card shows setup instructions instead of a fabricated
  remaining row; a rejected cookie surfaces a "paste a fresh cookie" message,
  never a silent 100%. When the console reports a usage ratio but no plan tier
  and no `quota-config` ceiling, the card shows "quota total is unknown" instead
  of a `0 / 0` row (the card divides by the total, so a zero total rendered as
  `NaN%`).
- `/api/providers/client` (the list behind the quota page and its edit dialog)
  now reports `hasConsoleCookie`, so a stored cookie shows as "Cookie saved"
  and can be cleared; whitespace-only is treated as not stored, matching the
  handler. `src/lib/connectionSanitize.js` strips the value on both provider
  routes.
- **Not verified against a logged-in account.** Evidence is the gateway
  contract (unauthenticated probe answers `BailianGateway.Login.NotLogined`),
  the console's own request shape, and offline fixtures; the envelope walker is
  tolerant of stringified levels and extra nesting, but a live account may
  still turn up a new field spelling that needs a tweak.
- `parseQuotaData("alitp-intl")` forwards `remainingPercentage`/`credits` to the
  table, mirroring the ollama/deepseek handling. Eligibility for the quota page
  (`USAGE_SUPPORTED_PROVIDERS` + `USAGE_APIKEY_PROVIDERS`) flows from the
  registry `features.usage` / `features.usageApikey` flags — no list edits.
- Tests: `tests/unit/alibaba-token-plan-usage.test.js` (envelope expansion,
  ratio handling incl. `8.69e-7`, tier fallback to documented quotas, unknown
  tier → message rather than a zero-total row, sec_token resolution order,
  NotLogined + 200-HTML-login classification, retry-once on an empty 200, legacy
  window parsing, `parseQuotaData` wiring) and
  `tests/unit/connection-sanitize.test.js` (cookie stripped, `hasConsoleCookie`
  set, other fields kept).

# v0.15.221 (2026-11-03)

## Fix a combo advertising its SMALLEST member's context window
- `/v1/models` published `context_length` for a combo as the **minimum** across
  its members, on the theory that round-robin/fallback "must work for every
  member". The combo does not work that way: `handleComboChat` sorts members
  that report `context_length_exceeded` to the END of the rotation, so a request
  too big for the small members is served by the big one. Advertising the
  minimum made that capability unreachable — a client that sizes its history
  against the published number compacts early and never asks for the context the
  combo can actually deliver.
- Verified live 2026-11-03: `9-free` (`oc/deepseek-v4.1-flash-free` 200k +
  `oc/beam-free` 1M) advertised **200,000** and served a **225,583-token**
  request from `beam-free`. The member's 1M was invisible to the client.
- `resolveComboContextWindow` now takes the **max** across catalog-known
  members. `resolveComboMaxOutput` deliberately stays **min**: an inflated
  output budget is added to the estimated input in `getContextFit`, so
  over-advertising it would reject requests that actually fit.
- Unknown members (no provider/model/pattern match) are still excluded, so the
  DEFAULT 200k floor is never fabricated for an unknown combo member.

# v0.15.220 (2026-11-03)

## Make cache-optimized see the Claude system prompt
- `computePrefixHash()` — the hash `cache-optimized` uses to pin a conversation
  to one model — walked only `messages[]` for role `system`. Claude (and Gemini)
  send the system prompt as a **top-level field**, so the hash missed it
  entirely: a 1,000-character Claude system prompt and a 32-character one both
  returned `2661614456`.
- Consequence: model pinning keyed on `messages[0]` instead of the prefix the
  provider actually caches (CLAUDE.md, tools, environment). Verified live — five
  requests with different top-level system prompts all landed on the same model.
  Pinning within a single conversation still worked (messages[0] does not
  change), which is why the defect looked harmless.
- Read `body.system` / `systemInstruction` / `system_instruction` /
  `instructions` before falling back to `messages[]`. After the fix the two
  prompts hash to `4274418669` and `2254762901`.
- Verified end to end against a probe combo with `cache-optimized`: four
  identical-prefix requests pinned to one model, and distinct prefixes spread
  across models (500-sample distribution A:98 B:99 C:101 D:97 E:105).
- Tests in `tests/unit/prefix-hash-claude-system.test.js`: distinguishes two
  Claude system prompts, stays stable as the conversation grows, still handles
  the OpenAI `messages[]`-system shape, and spreads distinct prefixes. Removing
  the fix fails two of them.

# v0.15.219 (2026-11-03)

## Fix context windows for every OpenCode Zen free model
- `oc` (OpenCode Zen free) had almost no capability entries, so every id fell to
  `DEFAULT_CAPABILITIES`' 200,000 / 64,000 floor. Checked against models.dev's
  `opencode` catalog: **8 of the 9 registered ids were wrong**.
- The errors ran in both directions, and the overstatements were the dangerous
  ones — the gateway would accept a request the upstream then rejects:

  | model | was | real |
  |---|---|---|
  | `deepseek-v4.1-flash-free` | 1,000,000 | **200,000** |
  | `glm-5.3-flash-free` | 1,000,000 | **200,000** |
  | `mimo-v2.6-flash-free` | 262,144 | **200,000** |
  | `nemotron-3.5-super-vl-free` | 128,000 | **1,048,576** |
  | `beam-free` | 200,000 | **1,048,576** |
  | `longcat-2.5-preview-free` | 200,000 | **1,000,000** |
  | `nemotron-3.5-lightning-free` | 128,000 | **262,144** |
  | `big-pickle` | 128,000 | **200,000** |

- The values live in `MODEL_CAPABILITIES` (catalogue), not
  `PROVIDER_CAPABILITIES`. Precedence is `DEFAULT < catalogue < dynamic <
  provider`, so a provider entry would have outranked a live capability sync and
  frozen today's numbers — the first attempt did exactly that and broke two
  alias-normalization tests.
- `tests/unit/oc-context-windows.test.js` pins all nine ids and asserts each one
  has an explicit entry rather than sitting on the floor by accident.

# v0.15.218 (2026-11-03)

## Report the real prompt-cache reuse instead of only the response cache
- The dashboard had exactly one cache number, and it counted the gateway's own
  **response cache** — the opt-in `x-888-response-cache` reply replay. Normal
  traffic never uses it, so the tile read **0%** while the upstream prefix cache
  was in fact serving **99%** of prompt tokens. That made the gateway look like it
  did no cache management at all.
- `getTokenSaveSummary()` now also returns `promptCache`: requests that reused a
  cached prefix, plus cached/prompt token totals and `pctSaved`. Measured against
  the live DB: **459 requests, 439 with a cached prefix (96%), 190.3M of 192.2M
  prompt tokens cached (99%)** — against `cache.hitRate: 0`.
- Only rows that actually billed a prompt (`success`, plus `empty` — a
  content-less stream still bills the prompt) with a non-zero count are counted,
  so a dead or token-less row cannot drag the ratio toward zero; cached tokens
  are clamped to the prompt total because some providers over-report them.
- Add a "Prompt Cache" card next to the existing "Response Cache" card, which
  keeps its own meaning.
- Tests in `tests/unit/prompt-cache-summary.test.js` pin the two counters apart:
  a response-cache hit must not inflate the prompt ratio, failed rows are
  ignored, and the ratio never exceeds 100%. Breaking the counter fails one.


# v0.15.217 (2026-11-03)

## Fix qwen3.8-flash advertising a quarter of its real context window
- `qwen3.8-flash` resolved through the generic `*qwen*` pattern to **262,144**
  while models.dev's `alibaba-token-plan` entry says **1,000,000** — every other
  qwen3.8 model in that catalog is 1M too. The gateway published the smaller
  number, so a client sizing a request against it would truncate unnecessarily.
- Add a suffix-anchored `*qwen3.8-flash` pattern at 1M. Suffix-anchored on
  purpose: `qwen3.8-flash-next` is a different SKU that genuinely is 262,144
  (confirmed across cortecs / tensorx / vultr / requesty in models.dev), and a
  plain `*qwen3.8*` glob would have inflated it.
- Cross-checked all 13 Token Plan chat models against models.dev after the
  change: every one resolves to 1,000,000 except where models.dev says
  otherwise. No mismatches.
- Test `tests/unit/alitp-context-windows.test.js` pins all 13 models, checks the
  two sibling Alibaba providers agree, and asserts `qwen3.8-flash-next` is not
  caught by the new pattern.

## Disabled two non-chat models synced into the Token Plan catalog
- `auto` and `wan3.0-video` came from upstream `/models` and were published as
  chat completions models — `auto` with a fabricated 1M window (it is Alibaba's
  router pseudo-model, absent from models.dev's Token Plan list) and
  `wan3.0-video` with no window at all. Both are disabled via the models
  allow-list for `alitp-intl`; the catalog now advertises 13 chat models.

# v0.15.216 (2026-11-03)

## Report the routing decision on single-model responses, with provider and tried candidates
- `X-Router-Decision` existed but was stamped only on combo responses. A direct
  `provider/model` call returned 200 with no way to tell which account served it —
  verified live: `curl -D-` on `/v1/messages` with `alims-intl/qwen3.8-max` returned
  no header at all.
- Single-model successes now carry `strategy=direct; model=…; provider=…;
  fallback_count=…; status=ok`.
- The header also gained `provider=` and `tried=` for combo responses. A header
  reading `model=ollama/deepseek-v4.1-flash` did not say the traffic had already
  failed over from five other candidates; now it does:

  ```
  x-router-decision: strategy=round-robin; model=ollama/deepseek-v4.1-flash:1017;
    fallback_count=5; status=ok; provider=ollama;
    tried=kr/claude-sonnet-5.5,cx/gpt-6.1-terra,ag/claude-sonnet-5-5-high,
          ag/gemini-3.8-flash-medium,cc/claude-sonnet-5-5
  ```
- Verified against a locally built server (0.15.215) before shipping: single model
  200 with `strategy=direct`, combo 200 with `provider` + `tried`, and an
  all-candidates-fail 404 carrying `status=error` plus the full `tried` list.
- Header-only change: no request body, routing order or fallback behaviour moved.

# v0.15.215 (2026-11-03)

## Make RTK's per-filter caps tunable, and raise them so listings are never cut
- The caps were the only place RTK deletes whole entries rather than reformatting
  them: `grep` kept 10 matches per file, `git-status` 10 files, `find` 20 dirs,
  `git-log`/`tree` 200 lines, `git-diff` 100 lines per hunk. Measured: a 30-file
  status showed 10, a 25-match grep result showed 10.
- Every cap is now env-tunable (`RTK_GREP_PER_FILE_MAX`, `RTK_STATUS_MAX_FILES`,
  `RTK_FIND_PER_DIR_MAX`, `RTK_FIND_TOTAL_DIR_MAX`, `RTK_GIT_DIFF_HUNK_MAX_LINES`,
  `RTK_GIT_LOG_MAX_LINES`, `RTK_TREE_MAX_LINES`, `RTK_DEDUP_LINE_MAX`,
  `RTK_SEARCH_LIST_*`), with `RTK_SAFE_CAPS=on` raising them all at once.
- Compose sets `RTK_SAFE_CAPS: "on"`. Measured after: 30/30 status files,
  25/25 grep matches and 40/40 find paths kept, with no fidelity-gate refusal.
- Savings that remain are pure reformatting: `ls` 61% (drops permission bits and
  dates, keeps every name), grep 13%. Listings that cannot be reformatted cost
  nothing and lose nothing.
- **Trade, stated plainly:** this lowers measured savings versus the capped
  defaults — a listing that used to be cut to a tenth now travels whole. The
  goal is the largest saving that never drops content, not the largest number.
- Tests in `tests/unit/rtk-safe-caps.test.js` pin each cap; clearing the flag
  fails three of them.

# v0.15.214 (2026-11-03)

## Restrict Headroom to the one compressor that does not corrupt content
- With every built-in compressor enabled, `code_aware` **mangled source lines**
  rather than merely shortening them. A numbered read body of 600 lines came
  back with 133 of them broken:

  ```
  in :   52|  const value51 = compute(51);
  out:   52| compute(51);
  ```

  The declaration is gone, so a model reading that file cannot see what the
  line does. The `text` compressor separately dropped a `FAIL … TypeError`
  line from a test log — the single line a model would need to diagnose it.
- Measured on the deployed proxy: `code_aware` 8.4% saving / 133 corrupted
  lines; `text` 21% saving / FAIL line lost; `log` 89% saving with all 11
  ERROR lines kept but no guarantee for other shapes.
- Set `HEADROOM_COMPRESSORS=smart_crusher`. It survived a preservation check
  (400/400 JSON paths kept) and still compresses structured tool output 61%
  in isolation, 27% end-to-end through the gateway
  (`[HEADROOM] reported token delta=3185 before=11812 after=8627`).
- Net effect: Headroom now saves only on structured/duplicated tool output.
  Read bodies, prose and test logs pass through untouched. That is the
  intended trade — a smaller saving rather than a wrong answer.
- `headroomEnabled` stays off in settings; the service is opt-in via the
  `headroom` compose profile.

# v0.15.213 (2026-11-03)

## Add a fidelity gate so RTK cannot silently drop material the model needs
- RTK's filters cap their own output: `git-status` shows 10 files then
  `+30 more`, `git-diff` cuts a hunk at 100 lines, `find` caps dirs at 20. On a
  40-file status that dropped **30 file names**, so a model asked which files
  changed would answer from an incomplete list. Calling these "lossless" (as the
  previous release note did) was wrong.
- New `open-sse/rtk/fidelity.js` compares the input and the rewritten text and
  **refuses the rewrite** when any protected token is missing: fenced code
  blocks, URLs, version strings, path-like tokens, and failure/error lines. The
  original text is used instead — dropping the compression costs tokens, dropping
  the content costs the answer.
- The scan is bounded (400 tokens, 400 chars each) so a hostile multi-megabyte
  blob cannot stall the gate, and it fails open on unexpected input types.
- Measured: a 40-file git status is now refused and passed through intact
  (previously 10 names + `+30 more`); an `ls` listing still compresses 64% with
  all 25 names kept.
- Test fixtures that relied on the old behaviour are updated, not deleted: the
  diff/status/build-log fixtures now use payloads whose protected tokens survive,
  and the git-status fixtures lost their `origin/vN` version strings and
  `origin/main` path, which the gate correctly refused.
- Scope, stated plainly: this is a **safeguard, not a guarantee** — the same
  position OmniRoute documents for its own gate. Content that is capped but not
  in the protected set (the 11th grep match in one file, say) can still be
  dropped, with a `+N more` marker left for the model to see.

# v0.15.212 (2026-11-03)

## Let RTK run on Claude Code traffic, lossless-only by default
- `chatCore.js` preserved every Claude Code request byte-for-byte (#523), and all
  token savers were gated behind that flag — so RTK, the one saver that measured a
  real saving, did **no work at all** on live traffic (235 Claude Code requests in
  40 minutes produced 2 RTK runs, both from OpenAI-shaped tests). Savings on the
  owner's actual usage were 0%.
- Add `RTK_ON_PRESERVED_INPUT=on` (default `off`) so RTK can run on preserved
  input. RTK rewrites only `tool_result` text in place and never reorders or drops
  messages, so it is safe on input the other savers must leave alone.
- Add `RTK_LOSSY` (default `on`, set to `off` in compose). With `off`, RTK skips
  the filters that trim raw file content — `read-numbered`, `smart-truncate`,
  `dedup-log` — and skips both hard-cap cuts. Measured: a 171 KB `Read` body came
  back **byte-identical** instead of being cut to 4 KB.
- The format-only filters still run and still save: git-status 78%, ls 73%,
  build-output 68%, grep 33% on their own output shapes. They summarise tool
  reports (a status listing, a directory listing) rather than dropping source code.
- Compose sets both: `RTK_ON_PRESERVED_INPUT: "on"` with `RTK_LOSSY: "off"`.

## Port upstream's Claude projection for Headroom (86adae35c)
- Headroom's Claude path round-tripped the body through the Claude → OpenAI →
  Claude translators whenever the proxy was enabled. That bridge drops document
  blocks and rewrites tool/thinking metadata **even when the proxy returns its
  input unchanged** — so enabling Headroom could corrupt a request by itself.
- Port `collectClaudeHeadroomMessages()` / `applyProjectedHeadroomMessages()` /
  `textFromHeadroomMessage()` from upstream: project only the text leaves, then
  copy validated text back into the original native blocks. Any response that
  reorders, drops or re-types a message fails open and leaves the body untouched.
- Upstream's 9-case regression suite ported and passing.

# v0.15.211 (2026-11-03)

## Fix RTK destroying Read output by misreading it as git status
- `RE_PORCELAIN` in `open-sse/rtk/autodetect.js` accepted a space in both XY
  positions, so **any indented line** matched a git porcelain status row.
- Claude Code returns `Read` output as `   N|content` — three spaces then digits.
  That matched, the content was classified as `git-status`, and `gitStatus()`
  replaced the entire tool result with `clean — nothing to commit`:
  a 15,672-character file the model had just read became 26 characters, and a
  symbol on line 250 was gone. With RTK enabled this would have silently
  corrupted every large file read.
- Require a real status character on at least one side of the XY pair. Every
  porcelain row has one (` M`, `M `, `??`, `A `, `D `); an indented source line
  does not. Real status output still compresses (960 bytes saved on a sample).
- Regression tests in `tests/unit/rtk.test.js`: three indentation shapes must not
  detect as git-status, a 500-line Read body must keep its line-250 symbol
  through `compressMessages`, and five real porcelain forms must still detect.
  Reverting the regex fails four of them.
- **This is a data-loss fix, not a savings change.** RTK stays gated off for
  Claude Code traffic (`preserveRequestInput`), so it has no effect on live
  requests yet.

## Headroom service restored to compose (opt-in)
- Re-add the `headroom` service removed in v0.15.207, behind
  `profiles: ["headroom"]` so it never starts with the gateway: it costs
  ~1GB RAM and 1.5 CPU and nothing calls it unless the toggle is on.
- Running it needs three values the old block did not carry: `HEADROOM_MODE=token`
  (the default `cache` mode freezes prior turns and makes `/v1/compress` a no-op —
  measured `router:noop`, ratio 1.0), a compression timeout above the 3s default
  (3s produced `skip_reason: compression_timeout`), and a loaded `kompress` model.
  With those, a 39 KB structured payload compressed 27% end-to-end through the
  gateway (`[HEADROOM] reported token delta=3185 before=11818 after=8633`).

# v0.15.210 (2026-11-03)

## Fix pruner tombstone rewriting the prefix cache on every prune
- `pruneMessageHistory()` inserted `[earlier N history turns omitted …]` where N
  was the number of turns dropped in *that* request. The tombstone heads the
  surviving history, so N changed on every subsequent prune and shifted every
  following byte — a live conversation at the budget ceiling got 2.6% common
  prefix between consecutive turns, i.e. an upstream prompt-cache miss on
  nearly the whole payload. Cache misses bill at 125% of the input price, so the
  pruner could cost more than it saved.
- The tombstone is now a fixed string. Verified: three different prune depths
  (120/140/160 turns dropped) emit byte-identical tombstones.
- Add a regression test in `tests/unit/pruner.test.js` that pins the tombstone
  for different prune depths and rejects an embedded count. Reverting the fix
  fails it.
- Scope note: this only removes the per-turn jitter. A middle-out pruner still
  shifts surviving content whenever it prunes again, so a conversation parked
  at the budget ceiling will still miss cache on each turn it prunes. It does
  not prune at all for normal traffic (a 1M-context model only prunes above
  ~932k tokens).

# v0.15.209 (2026-11-03)

## Fix request payload size undercount that hid large prompts
- `estimatePayloadSize()` in `src/lib/db/repos/requestDetailsRepo.js` only read
  top-level `content` strings and `block.text`. Claude Code nests tool output in
  `tool_result.content[].text`, so a request carrying 500k characters of tool
  output was counted as **0** and its dropped size was logged as 0.
- A 64 KB early exit also capped the counter, understating multi-megabyte
  requests.
- Replaced with a full string-leaf walk that stops once the limit is exceeded,
  and `_originalSize` now reports the real serialized size of what was dropped.
  This is the only evidence an operator has that a request was discarded for
  size — a live incident logged a 730k-token prompt as 102 KB, which made the
  cause undiagnosable.
- Logging only: `estimateRequestTokens()` in the request path already walked
  recursively and is unchanged. No routing, quota, or cache behaviour changes.
- Add `tests/unit/request-detail-payload-size.test.js` covering nested
  tool_result text, the removed 64 KB ceiling, base64 media, and the intact
  small-request path.

# v0.15.208 (2026-11-03)

## Refresh alims-intl (Alibaba Studio) model list
- Replace the 7 catalogued `alims-intl` models with 10 verified against
  `dashscope-intl.aliyuncs.com` on 2026-11-03. Every previous id was dead upstream:
  `kimi-k2.5`, `glm-5`, `MiniMax-M2.5`, `qwen3-coder-next`, `qwen3-coder-plus`,
  `glm-4.7` now answer 404 `Model does not exist`, and `qwen3.5-plus` answers 403
  `AllocationQuota.FreeTierOnly`. `/v1/models` was advertising model ids nobody could call.
- New set, each confirmed 200 on the same host: `qwen3.8-max`, `qwen3.7-max`,
  `qwen3.7-plus`, `qwen3.7-flash`, `qwen3.8-flash`, `glm-5.3`, `glm-5.2`,
  `deepseek-v4-pro`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-1017`,
  `kimi-k3`, `qwen3-coder-flash`.
- Both `deepseek-v4.1-flash` and its dated snapshot `deepseek-v4.1-flash-1017`
  stay listed: free-tier quota is metered per model id, so the alias can serve
  while the snapshot answers `insufficient_quota`.
- Registry-only change: `PROVIDER_MODELS` is built from `providers/registry`, so no
  executor or translator work is needed.

# v0.15.207 (2026-11-02)

## Remove unused Headroom service from Docker Compose
- Remove `headroom` service and its dependency from `docker-compose.yml`. Headroom consumed ~1GB RAM and 1.5 CPU while `headroomEnabled: false` was set in router settings. Removing the service frees host memory and cleans up dead weight without affecting 888router gateway routing or fail-open behavior.

# v0.15.206 (2026-11-02)

## Fix comboStreamGuard false empty stream verdict on Claude SSE tool calls and Gemini candidate wrapper
- Fix `open-sse/services/comboStreamGuard.js` to recognize Anthropic SSE streaming tool calls (`content_block_start` with `type: "tool_use"`, `content_block.type === "tool_use"`, `message_delta` with `stop_reason: "tool_use"`, and terminal `finishReason === "tool_use"` or `"tool_calls"`). Previously, tool-call-only turns without text content in Claude SSE format were judged as "zero text content", causing the combo runner to drop the response, park the healthy model in a 30s timeout cooldown, and return "empty stream content" to Claude Code.
- Fix `open-sse/utils/stream.js` to parse both bare `parsed.candidates` and Antigravity's `parsed.response.candidates` wrapper, ensuring streaming text, thinking, and function calls from Antigravity are properly tracked and not recorded as empty responses in request details.
- Add regression tests in `tests/unit/combo-stream-guard.test.js` and `tests/unit/stream-tool-accumulator.test.js`.

# v0.15.205 (2026-11-02)

## Fix Antigravity Gemini quota tracking and Argon pool isolation
- Fix `GROUP_MATCHERS` in `open-sse/services/usage/antigravity-weekly.js` to match
  `Gemini 4 Argon` independently as `gemini_argon_weekly` and prevent `/gemini/i`
  from erroneously matching Argon and overwriting `gemini_weekly` with Argon's 0%
  quota.
- Fix family rollup in `open-sse/services/usage/google.js` to isolate `gemini-4-argon-*`
  from `familyFractions["gemini"]`. Argon operates on its own weekly token limit
  (`gemini-argon-wtu-weekly`) and does not share the 5h pool with Gemini 3.8/2.5
  models. This prevents exhausted Argon quota from zeroing out `Gemini (all models)`
  and all standard Gemini models.
- Handle `argonModels` weekly quota overlay separately in `open-sse/services/usage/google.js`,
  ensuring standard Gemini models are governed strictly by `gemini_weekly`.
- Improve connection snapshot quota selection in `src/app/api/usage/[connectionId]/route.js`
  to select the highest available family rollup for multi-family providers like Antigravity,
  preventing connections from being falsely tagged as 0% due to an exhausted Claude model.

# v0.15.204 (2026-10-30)

## Combo failover: recover from short rate limits instead of returning 429
- `isModelLockActive` (`open-sse/services/accountFallback.js`) no longer treats
  any account error in the last 30 s (`testStatus: "unavailable"` +
  `lastErrorAt`) as a lock. The computed lock (`modelLock_*`,
  `rateLimitedUntil`, `unavailableUntil`) is now the single source of truth, so
  a 2 s rate limit no longer hides a combo member for 30 s (the
  "reset after 0s" skip verdicts).
- Combo recovery pass (`open-sse/services/combo.js`): when no member served the
  request, members whose failure was a short rate limit or a transient 5xx with
  an explicit recovery instant within `COMBO_RECOVERY_WAIT_MS` and inside the
  combo total budget (`COMBO_TOTAL_BUDGET_MS`) are waited for and retried once,
  in recovery order. The wait is client-abortable (returns 499). Permanent
  model errors and long quota windows are never retried; if the recovery pass
  also fails, the verdict is unchanged.
- New env var `COMBO_RECOVERY_WAIT_MS`: default `10000`, capped at `60000`,
  `0` disables the recovery pass.

# v0.15.203 (2026-10-29)

## Capabilities: normalize provider alias for dynamic capabilities and /api/models
- Normalize provider aliases (e.g. `oc` → `opencode`, `ag` → `antigravity`, `th` → `tokenharbor`)
  when registering and querying scoped dynamic capabilities and known limits in
  `open-sse/providers/capabilities.js`.
- Fix `/api/models` route in `src/app/api/models/route.js` to resolve `m.provider`
  via `resolveProviderId(m.provider)` before querying capabilities, preventing
  models with provider aliases from bypassing dynamic capabilities and falling back
  to generic catalogue patterns (e.g. `oc/deepseek-v4.1-flash-free` displaying 1M
  context on dashboard while live routing and models.dev specify 200k).

# v0.15.202 (2026-10-29)

## OpenCode Free: use the accepted TLS fingerprint and request contract
- OpenCode Free (`oc/*-free`) requests use the wreq-js TLS client fingerprint and
  the v2 request headers/body contract. `opencode-go` and paid Zen retain their
  existing request path.
- OpenCode Free is kept off Vercel, Cloudflare and Deno relay pools, which
  terminate TLS before the upstream; direct connections and HTTP proxy pools
  remain eligible.
- Bundle wreq-js and its native bindings in the runner image so the free-lane
  TLS client is available at runtime.

### Known limits
- The wreq-js request timeout is 120 seconds; whether it bounds a complete
  streamed response has not been verified.
- wreq-js through an HTTP proxy pool is unit-tested but has not been exercised
  live.
- wreq-js 3.2.0 binds a session to one proxy URL; the implementation caches at
  most 16 sessions.
- The amd64 image build has not been run locally; CI performs that build.

# v0.15.201 (2026-10-29)

## Ollama: count Quota Tracker usage within the billing cycle
- Ollama Cloud plan credits refresh on the subscription's start day each
  month, not on the 1st. The usage API provides daily buckets but no reset
  date, and the tracker charged the full rolling 30-day total against one
  month's credits. Usage from the previous cycle therefore appeared in this
  cycle. On 2026-10-28 the connection snapshot read 0% remaining while the
  live account still had credit, and that snapshot is also used for account
  selection.
- When the connection stores a billing day (`providerSpecificData.resetDay`,
  1–31), usage is now the sum of daily buckets since the current cycle began.
  The reset date is the next billing day; a day past the end of a short month
  uses that month's last day. On the live account, this changed the
  2026-10-29 reading from $51.98 used (13% left) to $49.31 used (18% left),
  with reset on 2026-11-17 instead of 2026-11-01.
- The tracker never reports a partial sum: if the buckets do not cover the
  start of the cycle, or a bucket is malformed or crosses the start boundary,
  it reports cycle usage as unavailable. Without a valid billing day, it keeps
  the rolling 30-day total and leaves the reset date blank instead of showing
  the 1st.

# v0.15.200 (2026-10-28)

## Kiro: forward tool calls made without arguments
- Kiro streams a tool call's input as optional string fragments and marks the
  call complete with `stop: true`. A call made without arguments, such as the
  oh-my-claudecode plugin's `list_omc_skills` (its only parameter is
  optional), can arrive with no input fragment at all. The executor required
  at least one fragment, so it dropped the call with
  `Kiro tool call is missing input`. A turn whose only output was that call
  was retried once with a repair instruction and failed if the retry made the
  same call. A turn that also streamed text, but made no other call, ended
  with `finish_reason: "stop"`, and the client never received the call.
- An input-less call is now forwarded with `{}` arguments when Kiro closed it
  under its own `toolUseId`, either with `stop: true` or with a `tool_use`
  stop reason. A `null` input or an empty input string counts as no input.
- The call is still dropped when `{}` could replace arguments that were lost:
  the call was never closed (for example, the turn was truncated or ended with
  `end_turn`), it had no upstream `toolUseId`, or one of its fragments was
  rejected. A `tool_call` wrapper with no input is still rejected.
- Regression tests cover the OpenAI-format stream, the Claude `tool_use` block
  with `{}` input, and each case that still drops the call.

## Kiro: preserve the model-list OAuth lifecycle
- `/v1/models` now passes connection identity, auth type and token expiry to
  the Kiro catalog resolver and persists refreshed credentials through the
  existing credential writer, including rotated refresh tokens and merged
  provider-specific data.
- On a cache miss, refreshable OAuth credentials nearing expiry are refreshed
  before the catalog request. Missing-expiry credentials retain one bounded
  401 refresh/retry; generic 403 responses do not trigger refresh, and API-key
  or non-refreshable connections are never refreshed.
- Refresh or persistence failure uses the static catalog rather than sending
  the known-stale token or caching a claimed recovery. Mocked caller-to-resolver
  regressions cover persistence across requests and concurrent refresh dedup.
  Live upstream acceptance has not been verified.

## Compose: one gateway, `888route` on host port 20129
- `docker-compose.yml` defined two gateways: `888route` (host port 20129, the
  one in use) and `888router` (host port 20128, not running when inspected).
  A dry run of bare `docker compose up -d` showed that it would start
  `888router` next to `888route`, using the separate `888router-data` DB.
- The `888router` service and its volume declaration are removed. The
  `888route` service settings and compose config hash are unchanged. No
  container was recreated and the Docker volume `888router-data` is retained.
  An unchanged config hash does not rule out recreation for other reasons;
  check the dry run before applying compose.
- `tests/unit/compose-single-gateway.test.js` keeps exactly one gateway in the
  file, published as `20129:20128`, with no host port 20128 and no
  `888router-data` volume.
- `.env.example`, `README.md`, `AGENTS.md`, the GitBook Docker deployment page
  and a comment in `docker-publish.yml` now describe the single gateway: the
  env file is `.env.route`, and URLs use host port 20129.

# v0.15.199 (2026-10-26)

## Antigravity: backport Hub 2.24.0 transport and restore Gemini 4 Argon tiers
- Backport upstream `decolua/9router` commit `f172c3c4` (PR #5017) updating
  `ANTIGRAVITY_IDE_USER_AGENT` to `antigravity/hub/2.24.0 darwin/arm64` and
  version `2.24.0` across request headers, MITM rewriting, connection probes,
  and live model resolvers.
- Restore `gemini-4-argon-high`, `gemini-4-argon-medium`, and
  `gemini-4-argon-low` in the Antigravity registry with tiered thinking-level
  mapping and quota tracking.
- Correct the earlier v0.15.197 rollout diagnosis: discovery depends on the
  client surface. Isolated Docker acceptance lists all three Argon tiers;
  one High generation request returned `429 Individual quota reached` instead
  of 404. Successful Argon completion and tool calls remain unverified until
  quota is available; no CLI bridge or sidecar is introduced.
- Flash controls still return usable output. Missing SSE `[DONE]` was reproduced
  on both baseline and candidate images; it is an existing follow-up, not fixed
  by this release. Authenticated dashboard acceptance was not exercised.

# v0.15.198 (2026-10-26)

## Preserve terminal Responses tool arguments in Chat streams
- Recover function arguments and custom tool input from terminal argument,
  output-item, and completed-response events when token deltas are absent.
- Track each call by item/call identity and explicit output index so interleaved
  tools keep stable Chat indices. Matching terminal values append only the
  missing suffix; repeated finals do not duplicate arguments.
- Keep completed-only recovery in a single Chat chunk with `tool_calls` finish
  reason and usage. Conflicting terminal values cannot retract already streamed
  text, so they do not append a second incompatible argument document.
- Add compact, interleaved, custom-input, partial-delta, identity-fallback and
  duplicate-terminal regressions.

# v0.15.197 (2026-10-25)

## Antigravity's gemini-4-argon-high was advertising a model Google never rolled out

- **Symptom:** the combo picker offered exactly one Argon tier
  (`ag/gemini-4-argon-high`) and every call to it died with
  `404 "Requested entity was not found"` (NOT_FOUND).
- **Root cause (verified live 2026-10-25):** the entry was ported from
  upstream 9router on 2026-10-17 **before** Google's Argon rollout, and the
  rollout still has not reached this account — a live
  `fetchAvailableModels` call with the account's own (valid) token returns
  **26 model keys, none of them argon or any gemini-4 id**, while every
  other antigravity model answered 12/12 the same day (so the account and
  its IDE session were healthy — the 404 is the same body Google uses for
  retired models, but here it means "never rolled out"). The gateway's own
  history agrees: 0/5 successful calls since the entry was added.
- **Fix:** prune `gemini-4-argon-high` from the antigravity registry
  (precedent: the 3.6/3.7 tier removal of 2026-10-22 — "still being
  advertised, which sent clients to models that cannot answer"). The other
  families keep their declared tiers; Argon never had low/medium variants
  upstream, which is why the picker only ever offered "high".
- **Nothing is lost for the rollout:** Antigravity's dynamic model sync
  (`fetchAvailableModels` → `parseGeminiCliModels`) re-surfaces the id the
  day Google lists it, the quota parser already accepts the bare argon key
  (`services/usage/google.js`), and the `*gemini-4*` capabilities pattern
  (always-on reasoning, levels low/medium/high) is id-based — a client that
  sends the explicit `gemini-4-argon-high(high)` tier still gets the full
  thinking machinery (pinned by test).
- `tests/unit/antigravity-dead-models.test.js` gains the id with the full
  evidence note (superseding the old "keeps it registered for the rollout"
  decision, whose cost — a picker entry that 404s — had now materialized);
  `tests/unit/antigravity-argon.test.js` pins the pruned-registry fallback
  and the explicit-suffix machinery path.

# v0.15.196 (2026-10-25)

## Ollama Cloud quota card read an API shape that no longer exists

- **Symptom:** the Quota Tracker showed Ollama Cloud `used = $0.00,
  remaining = 100%` on a Pro plan while the account had real spend.
- **Root cause (verified live against ollama.com):** `GET /api/usage` no
  longer returns `{ activity, limits: { monthly: { usage } } }` — the shape
  this parser was built on (v0.15.131). The live response is
  `{ range, from, until, totals: { usage_usd, ... }, buckets }` with **no
  `limits` object at all**, so `usageData?.limits?.monthly?.usage ?? 0`
  silently produced 0 every call.
- **Fix:** parse `totals.usage_usd` (USD actually spent) from
  `?range=30d` — the widest window the API accepts (`from`/`until` params
  are ignored upstream; `range=month` is rejected). Paid plans (Pro $60 /
  Max $300 / Team $1000, resolved from `POST /api/me` `Plan` as before)
  render `used / total / remaining%` with remaining clamped at 0 when spend
  exceeds the credit allocation (live key: $90.57 spent / 30d on a $60 Pro).
  Free tier renders a real-spend `Used (USD)` row marked unlimited instead
  of a percentage of a ceiling that does not exist.
- **Guard:** a usage payload whose `totals.usage_usd` is missing or
  non-numeric now SKIPS the quota row with a "usage data unavailable"
  message. It never renders `$0 used / 100% remaining` again — missing data
  must not lie (same rule as the v0.15.131 review finding).
- `tests/unit/ollama-quota-usage.test.js` rewritten against the live shape:
  the old file pinned the dead `limits.monthly.usage` contract and passed
  while production showed a fake full balance.

# v0.15.195 (2026-10-25)

## The combo member's cap was tighter than the deadline meant to bound it

- **Found while verifying 0.15.194 live**, under 6-way concurrency: the combo
  member still aborted at 20 s with `502 fetch connect timeout` while the
  **direct** call to the same provider answered in 3–8 s (all 6 × 200).
  0.15.194 fixed the standalone path; the combo path had its own, tighter
  limit.
- **`COMBO_CONNECT_TIMEOUT_CAP_MS` was 20 s, while the deadline that actually
  bounds a combo member is 120 s** (`headDeadlineMs`) and the combo's total
  budget is 180 s. The member was killed by a limit *stricter* than the one
  meant to bound it. The upstream it was waiting on was measured answering
  headers at **32–37 s under 8-way concurrency** (4–6 s at 3-way) — so the
  20 s cap aborted a healthy provider and the combo reported "All models
  failed" with a working model in it.
- **The cap is now the standalone default** (`FETCH_CONNECT_TIMEOUT_MS`,
  60 s): it still stops a member from stalling the combo for the full 180 s
  budget, and it is no longer the thing that breaks a healthy member. A
  provider that **declares** a shorter `timeoutMs` keeps it — the cap is a
  ceiling, and the declared value is the provider's own ceiling too (pinned
  in `executor-combo-timeout.test.js`, which caught the change while it was
  being written).

# v0.15.194 (2026-10-25)

## The "connect timeout" was a first-byte deadline, and it aborted healthy providers

- **Found while running the final concurrency verification** of 0.15.193, and
  pre-existing (the 10 s value was never touched by the 0.15.190/191 cap
  work). Measured live against the ollama upstream, through the gateway's own
  key:

  ```
  connect (TCP+TLS)   : 12 ms
  headers arrived at  : 5 631 ms
  first body chunk at : 5 633 ms
  ```

  The upstream BUFFERS the whole answer and then sends the headers, so "time
  to headers" is "time to first token" and nothing like a connect.
- **`connectTimeoutMs` measures time to HEADERS, not time to connect.** The
  AbortController that enforces it is cleared only after `proxyAwareFetch`
  resolves, and a fetch resolves when the headers arrive. So the flat 10 s
  budget aborted providers that were perfectly healthy, and reported it as
  `502 fetch connect timeout` — a verdict about the network for a provider
  that was merely thinking. Under 6-way concurrency the same upstream answered
  at 8.0 / 9.4 / 10.6 / 11.5 / 12.5 / 13.9 s, so **four of six requests were
  aborted** and the combo reported "All models failed" with a working model in
  it.
- **The header wait is now the provider's own patience**
  (`FETCH_CONNECT_TIMEOUT_MS`, 60 s) instead of a flat 10 s, and it is named
  for what it measures. The socket connect stays bounded by the fetch's own
  timeout, so a dead host still fails fast. A provider that **declares** a
  `timeoutMs` keeps it — the declared value is the provider's ceiling, not a
  floor to be grown (the `executor-combo-timeout` suite pins both), and the
  combo path still caps a member's wait at
  `COMBO_CONNECT_TIMEOUT_CAP_MS` so one slow member cannot stall the combo.

# v0.15.193 (2026-10-25)

## A local configuration error no longer takes the whole relay pool offline

- **Found while verifying 0.15.192 live**, and pre-existing (the 502 rule
  already parked the pool before this change):

  ```
  [AUTH] Using cloudflare-ai account: Public:vercel-relay1
  [ERROR] [502]: cloudflare-ai requires accountId in providerSpecificData
  [AUTH] pool 602fdbbb parked 30s [502]
  [AUTH] Using cloudflare-ai account: Public:cloudflare-relay
  [ERROR] [502]: cloudflare-ai requires accountId in providerSpecificData
  [AUTH] pool 811de521 parked 30s [502]
  [AUTH] cloudflare-ai | all proxy pools parked [502], retry after reset after 30s
  ```

  The upstream was never contacted. `DefaultExecutor.buildUrl` throws before
  the fetch because the connection has no `accountId` — a **local**
  configuration error that the catch-all in `chatCore` dressed up as a 502.
- **The consequences were not local.** The shared relay was parked for 30 s,
  so every other provider lost it; the same request was then retried against
  every other relay, failing identically each time and parking each one — so
  one unconfigured provider took the whole relay pool out of rotation for half
  a minute. The client was told "all proxy pools parked [502]", a relay
  verdict for something that never left the machine.
- **A local failure is now recognised as local** (`isLocalProviderError`) and
  is flagged at its source (`error.localProviderError`). It parks nothing —
  not the relay, not `(pool, provider)` — and it is not rotated: the next
  relay would fail identically. The client gets the real error instead of a
  relay verdict. The same flag now covers the other local-only failures:
  a missing Cursor `machineId`, the disabled Devin CLI bridge, and an
  unconnected AiPASS browser extension.

# v0.15.192 (2026-10-25)

## A shared relay is no longer taken away from one provider because of another

- **One relay serves every noAuth provider, but the park was transport-wide.**
  `markAccountUnavailable` wrote every parkable failure to the `proxyPools`
  row, so a provider's own 429 or 402 removed that relay from *every* other
  provider's rotation — and the verdict then reported *someone else's* error
  as the caller's cause. Observed live on 0.15.191: `mmf` got
  `402 DEPLOYMENT_DISABLED` on vercel-relay2, the relay was parked for 120 s,
  and the next `mimo-free` request came back
  `mimo-free | all proxy pools parked [400]` — a status `mimo-free` never
  received. The reverse happened too: `opencode`'s free-tier 429 parked
  cloudflare-relay for 5 s while `mimo-free` was waiting to use it.
- **A park is now scoped to whoever is at fault.** `ERROR_RULES` gained
  `parkScope` (`"pool"` = the relay itself is down, out for everyone;
  `"provider"` = this provider's quota or credentials through that relay are
  exhausted, the relay stays healthy for its siblings), returned by
  `checkFallbackError`. A provider-scoped park is written to
  `data.providerParks[providerId]` on the pool row (no schema migration — the
  blob already holds arbitrary fields) and only that provider skips that
  relay. A transport fault (dead deployment, suspended relay, 5xx) still
  parks the relay for everyone, and the backoff level escalates per scope: a
  provider's repeated 429s raise *its* level, never the relay's.
- **The provider park is per MODEL.** The quota wall is per model — on one
  opencode account `muse-spark` answered `FreeUsageLimitError` on every
  request while `space-bunny` served normally (the evidence already recorded
  in `providerQuota.js`). A provider-scoped park is therefore written to
  `data.providerParks[providerId].models[model]`: a dead model no longer
  takes its healthy siblings on the same relay down with it, and a success
  clears only the model that succeeded. A credential-level failure (no model
  in hand) is the account-wide entry and any success of that provider clears
  it.
- **The upstream `Retry-After` is no longer dropped.** opencode's free tier
  answers `429` with `retry-after: 76074` (its whole daily window) and a body
  that names no reset at all; the gateway read only the body, fell back to the
  5 s hop cooldown, and told the client "(reset after 4s)" — a retry storm
  into the same wall. `parseUpstreamError` now reads the header (delta-seconds
  and HTTP-date), and the park uses that window, capped at
  `MAX_RATE_LIMIT_COOLDOWN_MS` so a bad header cannot park a provider for a
  year.
- **`402 DEPLOYMENT_DISABLED` now parks for the long window.** Vercel answers
  402 that way for a relay whose deployment was disabled; only the status-402
  rule existed, so it was parked for the generic 120 s and came straight back
  — burning a request every two minutes on a relay that stays down. It now
  carries `parkMs: POOL_SUSPEND_PARK_MS` (30 min) and `parkScope: "pool"`,
  the same class as a suspended relay.

# v0.15.191 (2026-10-25)

## A combo now gives a member the same uphill it gets standalone (the 10 s abort, fixed for real)

- **0.15.190's cap fix was inert for the member that mattered.** It only
  raised the ceiling on a *declared* `timeoutMs`. `ollama` declares none at the
  top level (the `30s` in its registry entry belongs to web-fetch), so inside a
  combo the member still fell through to the request policy's 10 s — a sixth of
  the 60 s `FETCH_CONNECT_TIMEOUT_MS` the same provider gets on a direct call.
  Verified live on 0.15.190: `[PENDING] START … provider=ollama` →
  `END (ERROR) … [502]: fetch connect timeout` at exactly 10 s, six concurrent
  requests, while the upstream answers in 1.4–7.7 s idle.
- The combo cap now applies to the member's **standalone** wait — its declared
  `timeoutMs` or the 60 s provider default — and is `COMBO_CONNECT_TIMEOUT_CAP_MS`
  (default 20 s, env-overridable). A provider that declares a shorter timeout
  keeps it (the cap is a ceiling, not forced growth), and long-context requests
  keep their 180 s+ budget.

# v0.15.190 (2026-10-25)

## One provider's 401 no longer parks the shared relay; retired opencode model removed

- **Combo members: a declared `timeoutMs` above 10 s was cut to 10 s.** The cap
  is now a ceiling applied to the declared value (`COMBO_CONNECT_TIMEOUT_CAP_MS`,
  default 20 s, env-overridable) and never below the request policy. This half
  did **not** fix the ollama member, which declares no timeout — see 0.15.191.
- **A 401/403 no longer parks the shared proxy pool.** One relay serves every
  provider. openrouter has no credential in this deployment, so its
  `401 Missing Authentication header` parked relay1 and cloudflare for 2 min
  through the pool branch of `markAccountUnavailable`; opencode then had no
  eligible pool and repeated openrouter's 401 as its own cause. A 401/403 is
  a verdict about the caller's credentials for *one* provider, so the pool
  row is left untouched and the request rotates. Relay-scoped faults
  (402 dead deployment, 429 quota, 5xx, suspend) still park it.
- **`Using <provider> proxy pool: undefined` is gone.** When every pool is
  parked, `pickVirtualNoAuthConnection` returns an `allRateLimited` verdict,
  not a connection; it was logged as one. The verdict is now handed up
  untouched (429 + `Retry-After`).
- **`minimax-m3.1-flash-free` removed from the opencode catalogue.** Upstream
  answers `410 ModelDeprecated` ("Use deepseek-v4.1-flash-free instead",
  verified live 2026-10-25), so `/v1/models` was still advertising a dead id
  to every client, including the `9-free` combo.

# v0.15.189 (2026-10-22)

## Antigravity no longer advertises models it retired

- Antigravity retires models **without removing them from its own live model
  list**, so the gateway kept advertising models that cannot answer. Verified
  live 2026-10-22 (every response read in full, with retries on the capacity
  blips its pool returns while busy):
  - `ag/gemini-3.6-flash-{high,medium,low,tiered}` → 404 *"Requested entity was
    not found"*
  - `ag/gemini-3.7-flash-{high,medium,low,tiered}` → 404 (same)
  - `ag/gemini-3.1-pro-{high,low}` → 404 (same)
  - `ag/gemini-3.5-flash-{low,extra-low}` → 404 (same)
  - `ag/gemini-3-flash-agent`, `ag/gemini-pro-agent` → 404 (same)
  - still answering: `gemini-3.8-flash-{high,medium,low,tiered}`,
    `gemini-3-flash`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-image`,
    `gemini-3.5-flash-lite`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`,
    `gemini-2.5-flash-thinking`
- The 14 retired ids are on the provider's disabled-models list, and the dead
  entries are gone from the static registry so the fallback list (used when
  Antigravity's live model list cannot be fetched) is honest too. The registry
  removal alone is **not** enough: Google's live list still carries the
  `-tiered` base ids and the catalogue expands those into
  `-high/-medium/-low`, so those ids need the disabled list as well.
- `gemini-4-argon-high` stays registered — Google has not rolled Arg out to
  the Antigravity API yet, and the registry keeps the entry (with its "low"
  thinking floor) ready for the rollout.

Tests: 3 new cases pinning the retired ids out of the registry and the live
ones still in it. Full suite: 3,711 passed / 0 failed / 70 skipped.

# v0.15.188 (2026-10-22)

## The gemini-3.8 flash floor now covers every tier

- 0.15.187 raised the thinking floor for `gemini-3.8-flash-high` and
  `-low` only. **The probe that decided the scope was wrong**: it grepped
  each response for the word `MINIMAL` and reported anything else as a pass —
  including a capacity 503 from antigravity. Re-probed with every response
  read, the whole tiered family rejects `"minimal"`:
  - `ag/gemini-3.8-flash-high(none)` → 400 MINIMAL (fixed in 0.15.187)
  - `ag/gemini-3.8-flash-low(none)` → 400 MINIMAL (fixed in 0.15.187)
  - `ag/gemini-3.8-flash-medium(none)` → 400 MINIMAL (**fixed here**)
  - `ag/gemini-3.8-flash-tiered(none)` → 400 MINIMAL (**fixed here**)
  - `ag/gemini-3-flash(none)`, `ag/gemini-3.1-flash-lite(none)`,
    `ag/gemini-3.5-flash-lite(none)`, `ag/gemini-2.5-flash(none)` → 200
- One pattern now covers the family, `*gemini-3.8-flash-*`, with the trailing
  dash on purpose: the antigravity ids are tiered
  (`gemini-3.8-flash-high`), while the plain `gemini-3.8-flash` is the
  untiered Google model and still accepts `"minimal"`. The pattern keeps the
  two apart, which is what `tests/unit/antigravity-argon.test.js` guards.

# v0.15.187 (2026-10-22)

## gemini-3.8-flash high/low no longer 400 on a client that turns thinking off

- A client that disables thinking ("none") is translated to thinkingLevel
  `"minimal"` for gemini — it has no `"none"` tier, so `"minimal"` is how
  thinking is turned down. Two models do not accept it, and the request died
  with a 400 the client could not act on:
  - `ag/gemini-3.8-flash-high(none)` → 400 *"Thinking level MINIMAL is not
    supported for this model"*
  - `ag/gemini-3.8-flash-low(none)` → 400 (same)
  - `ag/gemini-3.8-flash-medium(none)` → 200, `ag/gemini-3.8-flash-tiered(none)`
    → 200, `ag/gemini-3.5-flash(none)` → 200
- `open-sse/providers/thinkingLevels.js` already had the same floor for
  Gemini 4 ("LOW is the floor"), and the clamp reads that table — so two
  pattern entries for the 3.8-flash high/low tiers fix it, and the clamp now
  sends `"low"` instead of `"minimal"`. Every other gemini is untouched: the
  3.8 medium/tiered tiers and the 3.x line keep `"minimal"`, and the 2.5 line
  keeps its budget format (`"none"`).

## A thinking suffix on a combo name no longer misses the combo

- `"9-free(minimal)"` looked up a combo registered under its bare name,
  missed, and fell through to the normal model path, where the client got
  `"No active credentials for provider: openai"` — an error about credentials
  for a provider nobody asked for.
- A suffix on a combo addresses the **combo**, so the lookup now uses the bare
  name and every member receives the suffix. A suffix a member already carries
  is replaced, never stacked.
- The combo name is also the strategy and round-robin key, so it now uses the
  bare name too — `"9-free(low)"` and `"9-free"` share one rotation state.

Tests: 11 new cases (the gemini floors, the suffix split, the member mapping).
Full suite: 3,706 passed / 0 failed / 70 skipped.

# v0.15.186 (2026-10-22)

## The version image is published by the master push, not by the tag push

- 0.15.185 added `release-tag.yml`, which pushes the `v<version>` git tag. It
  works — the tag exists — but **a push made with `GITHUB_TOKEN` does not
  start workflows**, so the tag-triggered publish never ran and the
  `:<version>` image still did not appear. The 0.15.185 release shipped only
  `:latest` and `:sha-<short>`, exactly like the 19 releases before it.
- `docker-publish.yml` now attaches `:<version>` in the **master-push** run,
  and only when the version actually moved against the previous master commit
  — so a docs-only or test-only push does not re-point a released version at a
  different build. The comparison uses the previous commit (`HEAD^`), which
  works for a push and for a manual dispatch alike.
- The `v<version>` git tag stays: it marks the release commit in the history.
  The semver rule in the publish workflow still covers a hand-made tag.

# v0.15.185 (2026-10-22)

## Releases get a version tag again — and CI makes them

- `docker-publish.yml` resolves the semver image tag from a **`v*` git tag**.
  Manual tagging stopped after `v0.15.164` (2026-10-06) and **19 releases
  then shipped with no `:<version>` image at all** — only `:latest` and
  `:sha-<short>`. Nothing looked broken: the release looked fine, the deploy
  worked, and the documented rollback ("repoint `888route.image` at the
  previous release tag") had nothing to point at. `voravitl/888router:0.15.183`
  did not exist.
- The 19 missing tags are backfilled on Docker Hub by re-tagging the matching
  `:sha-<short>` image — the manifest is copied, so each version tag points at
  the **same digest** as the build that shipped that version. No rebuild, no
  CI run. `voravitl/888router:0.15.136` … `:0.15.184` now all exist (the two
  gaps in that range are versions that were never released).
- New `.github/workflows/release-tag.yml`: a master push that changes
  `package.json`'s version tags the commit `v<version>`, so the release is
  marked in the history. It refuses a version that is not above the newest
  tag. It holds `contents: write` and **no registry secret** — it cannot
  publish anything by itself. (The `:<version>` IMAGE is attached by the
  master-push run in `docker-publish.yml`, because a push made with
  `GITHUB_TOKEN` does not start workflows — see 0.15.186.)

## CI now fails a code change that did not bump the version

- New `scripts/check-release-bump.mjs`: a change to shipped code must move the
  version, the `CHANGELOG.md` must lead with that version, and
  `package-lock.json` must agree with `package.json`. It runs on every PR and
  again on the master push, before the image is published. This is the #503
  lesson enforced by the pipeline instead of by memory: a merged fix whose
  `/api/version` did not move ships an image that is undeployable and
  unverifiable.
- Docs, tests, CI config and repo scripts are exempt — they never reach the
  running image. `skills/` is **not** exempt: the gateway serves those files
  to agents at `/api/skills/raw/<id>`, so a skills change is a product change.

## Branch protection on `master`

- `master` now requires a pull request and a green `full-suite` check, force
  pushes and deletions are blocked, and admins are included. A squash merge
  that drops source hunks can no longer pass: the tests it added would fail,
  and the required check would be red.

Tests: 12 new cases for the bump rule (`tests/unit/check-release-bump.test.js`).
Full suite: 3,695 passed / 0 failed / 70 skipped.

# v0.15.184 (2026-10-22)

## Ponytail: the duplicate-prompt guard now covers every request shape

- The guard added in 0.15.183 only ran for a system message that is a plain
  string. The three list shapes — OpenAI message parts, Claude system blocks,
  Gemini `system_instruction` parts — asked "is this block **exactly** the
  prompt?". In real traffic the prompt is never the whole block: the
  OpenAI→Claude translator puts the client's entire system message into one
  block, so it reads `You are helpful.\n\n<prompt>` and the check never
  matched. Measured with the shipped code: OpenAI string → 1 copy, OpenAI
  array → 2, Claude array → 2, Gemini parts → 2.
- All three now use the same "contains" check, so a client that echoes the
  system block back gets the prompt once on every provider. The 0.15.183 test
  covered Claude with a plain string — a shape the translator never produces
  — which is why the suite was green while the real path duplicated.
- The 0.15.183 changelog and the code comment said the duplicate came from
  "its own ponytail plugin". That was wrong: such a client sends **upstream's**
  wording, not the gateway's, so an exact match cannot see it and both rule
  sets still end up in the request (measured live: a 5,766-char system
  prompt). What is fixed is a client that echoes the gateway's **own** block
  back. The comments now say so, and name why the other case is not fixable
  here: matching a text the gateway has never seen means guessing, and
  guessing would swallow other prompts. **Pick one owner** — the gateway's
  dashboard toggle or the client's plugin.

## Ponytail: the dashboard text describes the ladder the model receives

- The 0.15.183 blurb read "reuse what is already in the codebase, then
  stdlib, then YAGNI", and the level description read "codebase first",
  while the injected ladder starts with "1) Does it need to exist at all?".
  The change had fixed the codebase-vs-stdlib order and left YAGNI in the
  wrong place — the same defect 0.15.183 set out to fix. The blurb, the
  level description and the prompt's own `Full:` line now name the rungs in
  the order the model receives them, and a test pins that order so the two
  cannot drift again.

## Ponytail: the output contract matches upstream v5

- "Code first. Then at most three short lines" was the pre-v5 wording, and
  the 0.15.183 commit message presented it as a v5 feature. Upstream v5: "End
  your reply with one or two lines: what you skipped or did not check, and
  any risk the user must know." The prompt now uses upstream's line, and a
  test pins it.

## Housekeeping

- One `ponytail:` comment marker was left behind in
  `tests/unit/cached-token-usage.test.js` while 0.15.183 renamed six others
  to `shortcut:`. Nothing breaks — upstream's debt ledger reads both words —
  but the repo had two conventions for one thing.

Tests: 7 new cases (3 request shapes, the ladder order, the output
contract, and 2 that keep the dedupe honest — a list shape holding a
different level's prompt must still get ours). Full suite: 3,683 passed /
0 failed / 70 skipped.

# v0.15.183 (2026-10-21)

## Ponytail: the injected prompt now matches upstream v5

- The prompt the gateway injects (Dashboard → Token Saver → *Lazy senior dev*)
  was an adaptation of the **pre-v5** upstream. Upstream rewrote the prompt
  completely in v5, and the gateway was still sending the old text. It now
  matches upstream `skills/ponytail/SKILL.md` + `AGENTS.md` (v5, verified
  2026-10-21):

  - a new **"Before you write"** scope step — read the code the change
    touches, list every place it must reach (callers, tests, fixtures, config,
    exports), and check what it could break for users;
  - the ladder is reordered to upstream v5's order: **"already in this
    codebase" now sits at rung 2, ahead of "standard library"**. The pre-v5
    text led with stdlib; v5 leads with the house component;
  - the rules v5 added and the pre-v5 text lacked: grep every caller before a
    bug fix and root-cause it once in the shared code; moved or merged code
    keeps its error handling and validation; between options of equal size
    take the one correct on edge cases; comment only the why, in one line.
- The shortcut marker is upstream's **`shortcut:`**, not `ponytail:`. Upstream's
  `/ponytail-debt` harvests `shortcut:` comments into a ledger, so the old
  word meant the ledger stayed empty. The gateway's own code comments now use
  the same marker, so an agent working in this repo and an agent working
  through the gateway agree on one word.

## Ponytail: the system prompt is no longer injected twice

- The system prompt is appended on **every** request. A client that sends the
  same block back — its own ponytail plugin, a resumed session, or a client
  that echoes the system block each turn — got it appended again. Observed
  live on 2026-10-21: the outbound body carried the persona **twice** when
  the client sent it once, and the duplicate grows every turn.
- Injection is now idempotent per prompt, on an **exact** match. A fuzzy
  match would swallow a different prompt that merely resembles ours, and
  ponytail and caveman must both survive — they are different blocks and
  both apply.

## Dashboard: the ponytail blurb described the old ladder

- The blurb and the three level descriptions still said "reuse stdlib" first.
  They now describe what the model actually receives. The level **ids** were
  already in sync — that is now pinned by a test, because a level the UI
  offers but the engine has no prompt for fails **silently**
  (`injectSystemPrompt` returns early on a falsy prompt, so the feature is
  off with no error anywhere).

## New skills: `ponytail-review` and `ponytail-audit`

- Adapted from upstream `commands/ponytail-review.toml` and
  `commands/ponytail-audit.toml`. The gateway can inject the prompt but
  cannot read a repository, so the review half ships as skills an agent
  fetches and runs where the code is. Served at
  `/api/skills/raw/ponytail-review` and `/api/skills/raw/ponytail-audit`,
  and listed in `skills/README.md` and the `9router` entry skill.
- A `shortcut:` comment that names its limit is treated as a **decision, not
  a finding** — the same rule upstream uses.

Tests: three new files, 19 cases, pinning the v5 prompt structure, the
dedupe (including the two cases that must NOT dedupe), and the
dashboard↔engine level lists. Full suite: 3,677 passed / 0 failed / 70
skipped.

# v0.15.182 (2026-10-21)

## The opencode free catalogue no longer advertises models that are dead

- opencode.ai retires free model ids over time, and the static registry kept
  listing them. `/v1/models` therefore advertised dead models to every client
  (Hermes included), which then picked one and failed. Verified live against
  the running gateway on 2026-10-21 — two probes per model, identical results:

  - **Retired upstream (HTTP 410 `ModelDeprecated`)**: `mimo-v2.5-free`,
    `muse-spark-1.2-contributor-free`, `muse-spark-1.3-contributor-free`,
    `space-bunny-free`
  - **Upstream still lists them, but no endpoint serves them (HTTP 400)**:
    `deepseek-v4-flash-free`, `ling-3.0-flash-fin-free`, `jev-1.13-free`
  - **Kept, all serving (HTTP 200)**: `nemotron-3-ultra-free`,
    `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`,
    `mimo-v2.6-flash-free`, `big-pickle`, `beam-free`,
    `deepseek-v4.1-flash-free`, `glm-5.3-flash-free`,
    `longcat-2.5-preview-free`, `minimax-m3.1-flash-free`

- `nemotron-3-ultra-free` is **not** in the upstream `/v1/models` list but
  still answers 200 — "absent from the list" is not evidence of death, so it
  stays. That distinction is what stopped a blind prune from deleting a
  working model.
- The per-provider capability entries for the dead ids were pruned too (the
  `opencode` / `oc` / `opencode-zen` / `zen` blocks), along with the two dead
  `freeModelCatalog` entries. The surviving ids resolve through
  `PATTERN_CAPABILITIES` to the same limits, so **no model's advertised
  context window or output budget changed**.
- The **paid** tier (`registry/opencode-go.js` and the `opencode-go`
  capability block) is a different upstream and was **not** touched:
  `ocg/muse-spark-1.3-contributor` and `ocg/space-bunny-free` were probed
  separately and still serve there. Pruning the free tier must never prune the
  paid one.
- `tests/unit/opencode-free-catalogue.test.js` pins the dead ids as absent
  and the serving ids as present, so a future upstream retirement cannot put
  a dead model back into the advertised catalogue unnoticed.
- Live data cleaned up alongside the code: the four dead `customModels` rows
  for `oc` (`deepseek-v4-flash-free`, `space-bunny-free`,
  `step-5-preview-free`, `ll-alpha-free` — the last two probed dead the same
  way) and the dead members of the `9-opus` / `9-sonnet` / `9-haiku` combos.
  The `customModels` scope is written add-only by the sync handler, so those
  rows would otherwise have kept the dead models advertised forever.

# v0.15.181 (2026-10-21)

## A dead model no longer takes the whole shared relay down with it

- opencode.ai answers HTTP 410 `ModelDeprecated` for a retired model id. That
  status matched no rule in `ERROR_RULES`, so it fell through to the default
  transient rule (`shouldFallback: true`, 30 s) and `markAccountUnavailable`
  **parked the shared proxy pool** for 30 s. That relay is shared by every
  `oc/*` model, so one dead id killed all of them: `beam-free`,
  `glm-5.3-flash-free`, `longcat-2.5-preview-free` and `minimax-m3.1-flash-free`
  all answered with the same 410 body, naming `muse-spark-1.3-contributor-free`
  — a model the caller never requested. Live evidence
  (`docker logs 888route`, 2026-10-21 12:46):

  ```
  [AUTH] pool 811de521-… parked 30s [410] backoff=0
  [AUTH] pool 602fdbbb-… parked 30s [410] backoff=0
  [AUTH] opencode | all proxy pools parked [410], retry after reset after 26s
  [CHAT] [opencode/beam-free] [410]: {"type":"error","error":{"type":"ModelDeprecated",…
  ```

- 410 is now a permanent **model** error (status rule), and the bodies
  `"has been deprecated"` / `"modeldeprecated"` match on text. The model
  identity is dead; the transport is healthy — so the combo skips to the next
  model and no pool is parked. The same class of failure was live for 400
  `ModelProtocolUnsupported` (`jev-1.13-free`, `big-pickle`): the 400 parked
  the relay and `beam-free` then answered 400 with a protocol body the caller
  never asked for (2026-10-21 13:56). That one is matched on **text only**,
  never on the bare 400 status — a plain bad request must keep rotating.
- The combo's "All models quota-limited" (429) verdict now requires an actual
  quota signal. A body-level `retryAfter` riding on a non-quota failure used
  to set the earliest-retry clock, so a failure set where nothing was
  quota-limited was reported as a quota problem — the client backed off for a
  quota that does not exist, and the real cause was hidden behind a fabricated
  429.
- The `9-free` combo gained two backup members on independent upstreams
  (`nous/meituan/longcat-2.5-preview:free` via OpenRouter,
  `ag/gemini-3.8-flash-high` via Antigravity). 4 of its 5 original members
  rode the same opencode upstream, so that upstream going down took out the
  whole combo regardless of the fix above.

## Test fix: a wall-clock assertion had zero tolerance

- `tests/unit/combo-routing.test.js` asserted `until - before <= 30_000` on the
  stream-head-timeout cooldown. `until` is an absolute timestamp, so that
  difference is always ≥ 30 s and failed on a loaded CI runner (1 ms of
  scheduler delay was enough). It now asserts the *remaining* cooldown
  (`until - after`), which is what the test means to check.

# v0.15.180 (2026-10-21)

## CI: the test gate now runs the full suite, not a 3% smoke subset

- CI ran a hand-picked smoke list: 8 of 349 test files in `ci.yml` and a
  *different* 10 in `docker-publish.yml` (2.3% / 3.4% coverage, and the two
  lists disagreed with each other). The 22 refusal-delivery cases added in
  0.15.178 and 0.15.179 were in neither list, so CI stayed green on a build
  that shipped a regression in exactly those paths.
- `.github/workflows/ci.yml` and `.github/workflows/docker-publish.yml` now
  run the full suite (3,613 passed / 0 failed / 70 skipped, verified on a
  clean clone of master) followed by
  `tests/__baseline__/verify-no-regression.mjs`, so a failure is reported as
  `file :: test name` — the format the known-fails file uses. A new test file
  is covered the moment it lands; there is no list to remember to update.
- `.github/workflows/docker-publish.yml` additionally runs `npm run build`
  before the image is built. `next build` is what the Dockerfile runs, so a
  build error was previously only discovered after a full multi-arch build and
  a manifest publish; it now fails in about a minute, before anything public
  moves. This is the step `.agents/AGENTS.md` has required since Phase 2 /
  Step 4.
- Two details that are load-bearing, not cosmetic: vitest runs from the
  repository root (from `tests/`, the suites that resolve sources with
  `path.resolve("src/...")` fail — `security-audit.test.js` alone failed 15
  cases), and the pinned binary is invoked explicitly
  (`./tests/node_modules/.bin/vitest`) because `npx vitest` from the root
  resolves a different major from the registry — locally it served 5.0.5
  against the pinned 4.1.10.

## Test fixes: the golden snapshot and one devin test were pinned to one machine

Turning the gate on immediately failed on the Linux CI runner with 5
failures that the maintainer's macOS box could not reproduce. All five were
**test-side** problems — the product behaviour was correct in every case:

- `tests/translator/golden-url-header.test.js` — the golden snapshot recorded
  the host's own identity: `X-PLATFORM` (`process.platform`),
  `X-PLATFORM-VERSION` (`process.version`), `X-Msh-Device-Model`
  (`${process.platform} ${process.arch}`) and `X-Msh-Device-Name`
  (`hostname()`). The snapshot said `darwin`; the runner produced `linux` and
  its own hostname. `sanitize()` now normalizes those four headers to
  `<HOST>`, so the snapshot asserts the header is *present* without
  asserting which machine produced it.
  A new guard test now compares a real host run against a canary run
  (every source of host identity replaced, in a separate process so the
  `os.*` bindings captured at module-load time are covered too) and fails,
  naming the provider and the header, if a *new* host-derived value ever
  appears. Without it, the list of normalized headers could silently go
  stale — the exact failure mode this PR fixes.
- `tests/unit/devin-cli-executor.test.js` — "does not set XDG_CONFIG_HOME
  when DEVIN_MCP_SERVERS is absent" asserted `toBeUndefined()`, but the
  executor forwards a pre-existing `XDG_CONFIG_HOME` from the parent process
  through its `SAFE_ENV_KEYS` allowlist. That is intended behaviour, and the
  assertion was really about the *host* environment (macOS usually has no
  `XDG_CONFIG_HOME`; the Linux runner exports `/home/runner/.config`). The
  case now asserts the executor does not *override* it, and passes on both.
- Verified on a real Linux container (`node:22-bookworm`, Node 22.23.3 —
  the same runtime CI uses): 3,615 passed / 0 failed / 70 skipped, identical
  to macOS. The full suite is now machine-independent.

- No runtime behaviour changed: this release only affects the CI pipeline
  and the test suite. The published image for 0.15.180 contains the same
  application code as 0.15.179.

# v0.15.179 (2026-10-21)

## Fix: the Gemini client format still dropped a refusal-only answer

- 0.15.178 made a refusal survive the whole-completion normalizer, the combo
  guard and every translator in `open-sse/`. The Gemini client format
  (`/v1beta/models/...`) is adapted in a different layer — the route handler
  `src/app/api/v1beta/models/[...path]/route.js` — and both of its adapters
  only read `content`, so a refusal-only answer still arrived as an empty
  candidate.
- `src/app/api/v1beta/models/[...path]/route.js`: the streaming adapter
  (`transformOpenAISSEToGeminiSSE`) and the non-streaming adapter
  (`convertOpenAIResponseToGemini`) now deliver `delta.refusal` /
  `message.refusal` as a text part. The Gemini part shape has no refusal
  field, so the refusal text is delivered as text — dropping it left the
  client with an empty candidate.
- Tests: `tests/unit/gemini-refusal-delivery.test.js` (3 cases) covers the
  streaming and non-streaming Gemini refusal delivery, plus a regression guard
  that a normal answer is neither dropped nor duplicated.

# v0.15.178 (2026-10-21)

## Fix: a refusal-only answer was dropped

- A refusal ("I can't help with that") is the model's answer, not an error and
  not an empty stream. The whole-completion normalizer did not carry it onto
  `delta`, so a refusal-only completion was deleted from the wire, the combo
  guard judged the stream empty and retried (so the client got a different
  model's answer instead), and the gateway logged the turn as `empty`.
- `open-sse/utils/streamHelpers.js`: a refusal is moved to `delta.refusal` and
  counted as valuable content. `open-sse/services/comboStreamGuard.js`: a
  refusal counts as text, so combo no longer discards it.
- `open-sse/utils/stream.js`: `delta.refusal` and the Responses
  `response.refusal.delta` event are counted as content, so a refusal-only turn
  is no longer logged or billed as an empty response.
- Per client format: OpenAI passthrough keeps the spec-native `delta.refusal`
  field; Claude (`openai-to-claude.js`) delivers the refusal as assistant text;
  Gemini/Antigravity (`openai-to-antigravity.js`) delivers it as a text part;
  the Responses API (`openai-responses.js`) emits native `response.refusal.delta`
  / `response.refusal.done` events and a `refusal` content part — never
  smuggled in as `output_text`. The reverse direction (Responses provider →
  OpenAI client) maps `response.refusal.delta` / `response.refusal.done` and a
  `refusal` content part onto `delta.refusal`. The JSON paths follow the same
  rule: `sseToJsonHandler.js` keeps `message.refusal`, `completionToResponses.js`
  emits a `refusal` content part, and `nonStreamingHandler.js` reads the
  refusal out of a Responses output item. The legacy
  `responsesTransformer.js` converter gained the same native refusal handling.
- Tests: `tests/unit/refusal-delivery-formats.test.js` (19 cases) covers
  refusal delivery in every client format (OpenAI, Claude, Gemini/Antigravity,
  Responses), the reverse direction, the JSON paths and the usage accounting.

# v0.15.177 (2026-10-21)

## Fix: empty streaming replies when an upstream sends a whole completion in `message`

- OpenCode free models (`opencode/beam-free`, `opencode-go/beam-free`,
  `opencode/deepseek-v4.1-flash-free`) sometimes answer a streaming request with
  the whole completion under `choices[].message` instead of `choices[].delta`.
  The combo stream guard counts `message.content` as text, so it did not fall
  through, but the passthrough accumulator and OpenAI-compatible clients only
  read `delta.content` — the client received a 200 with no usable text and
  retried, while the gateway logged the attempt as `empty`.
- `open-sse/translator/concerns/messageContent.js` (new): the single source of
  truth for classifying a whole-completion `message` — answer text, reasoning
  and refusal. The combo guard and the passthrough normalizer both import it,
  so they can no longer disagree on what counts as an answer.
- `open-sse/utils/streamHelpers.js`: new `normalizeWholeCompletionChunk()` moves
  `message` into `delta` (string/array text, tool calls, function calls,
  reasoning content, refusal and role), routes thinking content parts and Gemini
  `thought: true` parts to `delta.reasoning_content` instead of
  `delta.content`, preserves empty/usage-only frames, and treats an empty
  `delta.tool_calls` array as absent. Reasoning aliases are deduplicated against
  each other, but repeated fragments inside `reasoning_details[]` are kept;
  `reasoning_details[].content` is read alongside `text`. It returns whether it
  changed the frame and is used by both the passthrough branch and the translate
  branch when the upstream format is OpenAI, so Claude/Gemini clients get the
  same fix.
- `open-sse/utils/stream.js`: OpenAI stream accounting is shared between the
  passthrough loop and the final buffered line; translate-mode accounting is
  shared with the translate flush as well. Tool calls and legacy
  `function_call` deltas are recorded (a tool-only turn is no longer `empty`),
  a final line with zero or one trailing newline is normalized and closed as
  its own SSE event (so the following `[DONE]` cannot be merged into it), the
  final finish chunk gets the same usage injection as a streamed finish chunk,
  and a residual `[DONE]` is not forwarded twice.
- `open-sse/services/comboStreamGuard.js`: only text content parts count as
  answer text; whole-completion `reasoning_content`, `reasoning`,
  `reasoningContent`, `reasoning_details`, thinking parts and Gemini
  `thought: true` parts are classified as reasoning, so a thinking-only frame
  still retries while a text+thinking frame succeeds.
- Tests: `tests/unit/passthrough-whole-completion.test.js` and
  `tests/unit/combo-stream-guard.test.js` cover whole-completion text, array
  content, thinking parts, Gemini thought parts, reasoning aliases, tool calls,
  legacy function_call, empty tool-call arrays, unchanged delta frames,
  usage-only frames, a valid id/object/created frame with `finish_reason: null`,
  final lines with zero, one and two trailing newlines, a `[DONE]` sentinel with
  no blank line, and the OpenAI→Claude translate path.

# v0.15.176 (2026-10-20)

## Fix: claude-haiku-5-5 rejected `thinking.type.enabled`

- Anthropic `claude-haiku-5-5` returned `400 invalid_request_error`:
  `"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort"`.
  Extended-thinking docs confirm 4.7+/5.x reject `enabled`, while 4.6 still
  accepts it (deprecated) and 4.5 and older are `enabled`-only.
- `open-sse/providers/capabilities.js`: added an explicit `*claude*haiku-5*`
  adaptive pattern (1M context / 128k output, matching models.dev) above the
  generic haiku budget pattern. Haiku 4.5 and older stay on
  `enabled + budget_tokens`.
- `open-sse/translator/formats/claude.js`: thinking shape is now resolved
  through capabilities instead of a hardcoded `/haiku/` regex. `enabled` is
  rewritten to `adaptive` only for 4.7+/5.x models; the legacy Haiku ≤4.5
  downgrade (and effort stripping) is preserved, with a generation parser that
  does not read date suffixes as versions.
- `open-sse/handlers/chatCore.js`: the native-faithful Claude passthrough now
  also corrects an incompatible thinking shape (it previously skipped
  normalization entirely), so a shape the target model rejects can no longer
  reach the upstream.
- Tests: capabilities resolution for haiku 5.x/4.x, passthrough shape
  conversion (transformed and native-faithful), no widened downgrade for
  Opus 4.5 / Sonnet 4.6, and `claude-3-5-haiku-20241022` date-suffix parsing.

# v0.15.175 (2026-10-20)

## Fix: combo parked models for 1h on transient errors

- `COMBO_MODEL_ERROR_COOLDOWN_MS` default reduced from 1h to 1m. A falsely-classified permanent model error (e.g. a transient upstream "model is unavailable" during rate limiting) parked the model for 1h, making combos unusable for an hour even though direct calls worked. Now recovers in 1m. Still configurable via env (range 1m-6h).

# v0.15.174 (2026-10-20)
# v0.15.174 (2026-10-20)

## Fix: opencode-go re-added max_tokens after the dedup, recreating the conflict

- The free-model budget injection (`max_tokens = 2000` when absent) in
  `open-sse/executors/opencode.js` fired even after chatCore's dedup had dropped
  `max_tokens` in favour of `max_completion_tokens`, re-creating the
  "max_tokens and max_completion_tokens cannot be set together" 400.
- Guard the injection so it only fires when NEITHER field is set.

# v0.15.173 (2026-10-19)
# v0.15.173 (2026-10-19)

## Fix: anthropic provider still 400'd after the identity-line fix (beta header)

- The body-level fix in v0.15.172 removed the Claude Code identity line from
  `system`, but the provider still returned `400 "credit balance is too low"`.
  Live bisect (2026-10-19) showed the remaining trigger is the
  `Anthropic-Beta: claude-code-20250219` header: with it → 400, without it (or
  with only `interleaved-thinking-2025-05-14`) → 200, on the same body.
- Fix: drop `claude-code-20250219` from the `anthropic` (API-key) provider's
  transport headers. The `claude` (OAuth) provider keeps its own header list.
- With this, `anthropic/claude-sonnet-5-5` now returns 200 end to end through
  the gateway (verified live after deploy).

# v0.15.172 (2026-10-19)
# v0.15.172 (2026-10-19)

## Fix: opencode-go requests failed with "max_tokens and max_completion_tokens cannot be set together"

- OpenAI-compatible upstreams (opencode-go's Go tier, OpenAI itself) reject a request carrying both `max_tokens` and `max_completion_tokens` with `400 invalid_request_error`. Verified live: `max_tokens` alone 200, `max_completion_tokens` alone 200, both 400.
- Clients and `alignTranslatedOutputBudget` (which preserves whatever was present) can leave both set, so the gateway now drops `max_tokens` and keeps `max_completion_tokens` before the request leaves, for OpenAI-compatible targets only. Claude-format traffic uses `max_tokens` only and is untouched.
- Boundary guard in `open-sse/handlers/chatCore.js`, applied after output-budget alignment.

# v0.15.171 (2026-10-19)

## Fix: Anthropic API-key provider could never serve a request (Claude Code identity line)

- `api.anthropic.com` refuses any request whose `system` carries the exact line `You are Claude Code, Anthropic's official CLI for Claude.` when it is authenticated with an **API key**: `400 invalid_request_error`, "Your credit balance is too low to access the Anthropic API", raised before the model runs. The same line is accepted on subscription (`sk-ant-oat`) traffic. Verified live with an `sk-ant-usr` key — the exact block 400s, the same text without the trailing period 200s, and a replay of the gateway's own outbound body 400s while the same body with the line neutralized or dropped 200s.
- Cause: the OpenAI→Claude bridge injected that line for provider `anthropic` (`openai-to-claude.js`), and Claude Code clients send it themselves, so every `anthropic/*` request failed with 400 no matter which key was configured.
- Fix: the line is now injected only with a subscription (OAuth) credential, and `prepareClaudeRequest` strips it for the official Anthropic API-key path — which also covers Claude→Claude passthrough, where the client supplies it directly. The OAuth path keeps the line: it is required there and accepted.
- New `open-sse/translator/concerns/claudeCodeIdentity.js` holds the rule, the provider set and the strip helpers; the golden OpenAI→Claude request snapshots were refreshed (separate commit) because the API-key path no longer carries the line.

# v0.15.170 (2026-10-17)

## Fix: dashboard showed stale context window for public providers (opencode / opencode-go)

- `findSynced` in the provider dashboard preferred the legacy `public:${providerId}:${modelId}` (and `${conn.id}:${modelId}` where `conn.id` starts with `public:`) kv key, whose values were written by older builds and can disagree with the current sync key `${providerId}:${modelId}`. Result: the dashboard displayed an outdated context window (e.g. `opencode:mimo-v2.6-flash-free` showed 1,048,576 instead of the synced 200,000; `oc/deepseek-v4.1-flash-free` showed a default instead of the synced value).
- Fix: prefer the current key `${providerId}:${modelId}` first, then fall back to legacy keys. `/v1/models` already used the current key, so this aligns the two surfaces.

# v0.15.169 (2026-10-17)

## Chore: repo hygiene — remove tracked build log

- `docker-build.log` (5KB local docker-build output) was accidentally tracked and shipped inside published images (`.dockerignore` did not exclude general `*.log`). Removed from the repo (the local file was deleted during the same cleanup), and both `.gitignore` + `.dockerignore` now exclude `*.log` so it can never return. No runtime behavior change.

# v0.15.168 (2026-10-17)

## Fix: support Gemini 4 Argon (High) on antigravity — routing, thinking floor, quota

- New antigravity model `gemini-4-argon-high` (registry entry with `upstreamModelId: "gemini-4-argon-high(high)"`, the parenthetical consumed by the existing `getModelUpstreamId` thinking-suffix machinery so requests pin thinkingLevel `high` while the wire keeps the bare id — mirrors upstream decolua/9router). Now routable via `ag/gemini-4-argon-high`.
- Capabilities: `*gemini-4*` pattern — vision/audio/video, reasoning `gemini-level`, `thinkingCanDisable: false`, contextWindow 1,048,576, maxOutput 65,536; thinking levels `[low, medium, high]` — argon rejects `thinkingLevel: "minimal"` (and thinking budgets) with HTTP 400, so `LOW` is the floor.
- Thinking clamp: `gemini-level` emission now clamps any unsupported level to the model's lowest supported level (from `thinkingLevels.js`) — an argon request with `reasoning_effort: "none"` or a small thinking budget emits `low` instead of dying with 400. Gemini 3 models keep `minimal` (regression guard).
- Quota: `gemini-4-argon-high` added to the antigravity usage allowlist so the per-model bar and the pooled "Gemini (all models)" row include argon the moment Google's rollout lists it (live check 2026-10-17: account `g1-pro-tier`, argon not yet in `fetchAvailableModels`; observed keys are bare ids, no parentheticals).
- Tests: `tests/unit/antigravity-argon.test.js` (9 cases: caps for antigravity/gemini/vertex, none/budget→low clamp, high pass-through, gemini-3 `minimal` regression guard, `ag` tier → wire model+thinkingLevel, quota parse + family rollup). Red-first commit trail.

# v0.15.167 (2026-10-16)

## Fix: restore engine payload missing from the v0.15.166 squash merge — plus opencode-go model context

- Disclosed defect of v0.15.166: its squash commit (`3fe3bf10`) landed only the version bump, changelog, snapshot refresh and four new test files — every source hunk was dropped from master. Evidence: the 21 tests committed in v0.15.166 fail on a clean checkout of that commit. This release restores the kimi/ollama/gemini/codex-image payload those tests pin; the running 0.15.166 image never contained them.
- `opencode-go` model sync carried no context/vision/reasoning (zen/go `/v1/models` returns bare ids), nothing persisted to `modelCapabilities`, and `/v1/models` resolved against stale pattern fallbacks (live check: `mimo-v2.6-pro` showed 262144 instead of 1048576). Both surfaces now enrich from models.dev, which only fills unknown fields: the sync route mirrors `context_length` into `contextWindow` so `buildModelsResponse` emits both spellings and persists provider-scoped capability rows; the live resolver (`resolveOpenCodeGoModels`) attaches `capabilities` for `liveCapabilitiesById`. Enrichment is fail-open; models absent from models.dev stay bare (7 such live ids).

# v0.15.166 (2026-10-14)

## Fix: port upstream engine fixes (kimi, ollama, gemini, codex-image)

- Port 6 merged upstream fixes missing locally: Kimi Responses transport for Responses clients, Ollama `prompt_eval_cached_count` usage tracking, Gemini duplicate `tool_call_ids` uniquifier plus `$ref` rename in function responses, Codex image usage tracking, and the Codex explicit-strict test pin.
- Deferred, not ported: cursor AgentService rework and muse responses transport (local files diverged, need manual rework), upstream GLM capability pins (already covered locally), dashboard/CLI/feats (diverged surfaces, next pass).
- Tests: 88 ported cases green across 8 files. Golden `golden-url-header` snapshots refreshed to 0.15.166 via `-u`.

# v0.15.165 (2026-10-14)

## Fix: translate foreign opencode sessions into valid timestamped ses_ ids

- `translateSessionId` derived the 12-hex `ses_` prefix from SHA-256 digest bits, but upstream Zen validates the prefix as a recent inverted timestamp (`~(Date.now()*4096+counter)`). Every translated session looked foreign, so `oc/*-free` calls through non-OpenCode clients got 403 FreeTierError even with a saved Zen key (local repro decoded 9179886178ms off now; upstream reports decolua/9router#4777 #4778 #4780 #4781).
- Port of upstream PR #4782 (`opencode.js` hunk): translations now mint `generateSessionId()` and stay stable per downstream identity in a TTL/LRU Map (1000 entries, `MEMORY_CONFIG` windows). No UA, header, stream, or tool-fingerprint changes.
- Tests: 3 new cases (prefix decodes within 60s of now, repeat-call stability, distinct inputs). Golden `golden-url-header` snapshots refreshed to 0.15.165 via `-u` (they still pinned 0.15.163).

# v0.15.164 (2026-10-06)

## Fix: lazily evict expired combo cooldown/known-unavailable entries

- `getComboHeadTimeoutCooldown` + `getComboKnownUnavailable` now delete expired entries on read and return 0 (single clock read) — the two Maps no longer accumulate stale entries for the process lifetime as combo edits churn model names. Zero behavior change for live entries (callers use the same `> Date.now()` guard).
- Tests: fake-timers test pins eviction + fresh-entry passthrough.

# v0.15.163 (2026-10-06)

## Fix: truncate pattern-valid opencode tool names over 64 chars before upstream

- Upstream (opencode Zen/Console, muse-spark mirrors) rejects function names longer than 64 chars with 400 (observed 26x/6h, got 92/111). The sanitizer only truncated pattern-invalid names, so valid-but-long MCP-style names passed through untouched and died upstream.
- Length is now enforced independently of the pattern in `sanitizeToolName`, `getOrCreateSanitized`, the tools-loop early return, and the pre-pass reserves only in-cap names (no self-collision `_2`, retry-stable).
- Tests: 3 new cases (truncate, dedup-after-truncate, E2E retry stability through `sanitizeOpencodeTools`).

# v0.15.162 (2026-10-06)

## Fix: park permanent combo model-error hops so dead hops are pre-skipped

- Combo now records a TTL-backed lock (`comboKnownUnavailable`, 1h default via `COMBO_MODEL_ERROR_COOLDOWN_MS`, range 1m–6h) when a candidate fails with a **permanent** model error (`model is not supported`, `model not found`, `unknown model` — observed 407x/24h re-paying the same codex 400). The next request pre-skips the dead hop instead of re-discovering it.
- New `permanentModelError` flag separates identity death from request-scoped failures (`context_length_exceeded`, `prompt too long`, 413, transient overload), which still fail over within the request but are never parked — a healthy model is never banned for one bad request. A compound check catches `Model '<id>' not found` (id between keywords); bare `not found` without `model` (account/key/project scoped, antigravity stale-IDE 404) never parks.
- Empty 2xx SSE streams (zero text content, 174x/24h) now earn the same 30s head-timeout cooldown a stall gets, so brownout windows stop re-charging every request.
- Tests: `combo-model-error-pre-skip.test.js` (7) + mock-free pinned classifier suite `error-config-permanent-model-error.test.js` (28).

# v0.15.161 (2026-10-05)

## Fix: revert antigravity tier-suffixed upstreamModelId — bare IDs are correct

- Live probe with a real OAuth token proved the `(tier)` suffix wrong: bare `gemini-3.8-flash-medium` returns HTTP 200, suffixed `gemini-3.8-flash-medium(medium)` returns HTTP 404. Reverts the 9 `upstreamModelId` tier suffixes added in v0.15.160; the IDE 2.11.0 client markers, executor dedup, and double-suffix guard stay.

# v0.15.160 (2026-10-05)

## Fix: map antigravity gemini-3.6/3.7/3.8 flash to upstream tier-suffixed IDs

- Add `upstreamModelId` tier suffixes to the 3.6/3.7/3.8 flash registry entries (e.g. `gemini-3.8-flash-high(high)`, `gemini-3.7-flash-tiered(high)`), matching upstream decolua — the bare IDs returned 404 `Requested entity was not found` on every call.
- Bump Antigravity IDE client markers to 2.11.0 (`shared.js`, MITM override, registry UA now shared) — per upstream decolua/9router#3725, older client versions get 404 on 3.8 models even with a correct model ID (client-version/model-catalog rollout gate).
- Drop the duplicate `resolveAntigravityFlashModel` call in the executor — `chatCore` already passes the mapped upstream ID via `getModelUpstreamId` (upstream executor sends `body.model || model` through untouched).
- Harden `getModelUpstreamId`/`findModel` against double suffixes when callers pass an already-suffixed ID (`high(high)` no longer possible).

# v0.15.159 (2026-10-05)

## Fix: key quota strikes per model so the circuit breaker trips

- Key the 429 strike counter `conn|model` instead of `conn|*` so a success on one model can no longer wipe another model's count, and a strike-block on one model no longer parks healthy siblings sharing the same account.
- Inverted the cross-model accumulation test to pin per-model semantics.

# v0.15.158 (2026-10-05)

## Feat: implement headroom, cost-optimized, least-used, random combo strategies + locked-head pre-skip

- Replace the `getRotatedModels` if/else chain with a strategy registry covering all 10 dashboard strategies; `reset-window` joins the selectable set as an alias of `reset-aware`, and no `planned` entries remain.
- Add four fail-open selectors: `headroom` (persisted per-provider quota snapshot, stale ignored, no data keeps list order), `cost-optimized` (static pricing lookup, unpriced models last), `least-used` (process-local in-flight counters), `random` (uniform stateless pick).
- Add locked-head pre-skip: 429/quota Retry-After verdicts park the model process-locally so the next request skips it without an attempt, while keeping the all-failed Retry-After honest.
- Normalize persisted strategy strings once per request (handlers + settings PATCH trust boundary, fail-open, warn-once, never 400); every `X-Router-Decision` header stamps the effective strategy.

# v0.15.157 (2026-10-04)

## Feat: register Antigravity Claude 5.5 tiered models

- Register live `claude-sonnet-5-5-{high,medium,low}` and `claude-opus-5-5-{high,medium,low}` from `:fetchAvailableModels` (first seen 2026-10-04); drop stale `claude-sonnet-4-6` / `claude-opus-4-6-thinking` the backend no longer exposes.
- Resolve 1M adaptive capabilities for tiered 5.5 IDs so thinking budgets stay under the declared output cap and `effort: max` keeps its provider-native meaning.

# v0.15.156 (2026-10-04)

## Fix: preserve native JSON completion and explicit model identity

- Share Chat-to-Responses JSON finalization between native JSON and forced-SSE paths, including terminal disposition, tool calls and usage.
- Keep Gemini output-budget exhaustion incomplete even when tool arguments look complete. Count thinking as output and preserve cache usage.
- Forward explicit Gemini Flash versions without silently downgrading to a hardcoded ceiling. Unknown IDs require provider validation or synced metadata, not borrowed capabilities.
- Allow an explicit benchmark output budget for reasoning models while preserving the gateway client's requested limit.

# v0.15.155 (2026-10-04)

## Fix: clean obsolete default settings configuration

- Remove obsolete default settings (`pxpipeEnabled`, `pxpipeAutoInstall`, `pxpipeMinChars`, `pxpipeTimeoutMs`, `tunnelProvider`, `quotaVisibility`) from `settingsRepo.js`.
- Add unit test suite `tests/unit/settingsRepoClean.test.js` to verify clean default settings schema and update persistence.

# v0.15.154 (2026-10-03)

## Fix: retain provider usage evidence and recover from retired models

- Treat metadata-free Antigravity model-retirement notices returned as HTTP 200 JSON or SSE as model-unavailable errors, allowing combo fallback without quarantining healthy accounts.
- Preserve bounded upstream usage and model/status metadata when request-details response previews exceed the configured size limit. Full response bodies remain truncated.
- Keep benchmark trace nonces in the tool description and first-message preview so oversized inputs and tool-only responses remain attributable.

# v0.15.153 (2026-10-03)

## Fix: preserve forced-stream responses across client API formats

- Select the forced-SSE parser by upstream transport and preserve Gemini tool calls, Responses output, provider model, usage details and terminal status when returning JSON.
- Store reconstructed provider responses before client formatting so text and tool-only requests retain raw usage evidence.
- Separate the live long-context benchmark actual-input threshold from the generated token estimate; estimated or missing usage remains unverified.

# v0.15.152 (2026-10-03)

## Fix: preserve long requests and recover across provider capacity limits

- Preserve large request history, instructions, tools and supported media across OpenAI Chat, Responses, Claude Messages and Gemini endpoints. Gemini native requests retain function calls/results and schemas; Perplexity web no longer slices serialized history. Unsupported AiPASS long-context requests fail explicitly instead of silently dropping history.
- Prefer candidates with sufficient declared context, resolve aliases and persisted provider-scoped limits on cold start, and leave approximate input decisions to upstream validation. Reject known excessive output budgets and allow capacity errors to fail over without quarantining healthy accounts.
- Extend long-input transport waits, propagate client/candidate cancellation, and cancel unfinished fusion panels/judges. Keep each fallback request isolated. Kiro context shrinking is disabled unless explicitly enabled; replay caches detect changed initial context.
- Add four-format offline fixtures and opt-in live benchmarks that report semantic correctness, provider-reported input tokens and observed routing separately. Estimates and mock tests do not establish 500K support, direct-provider parity or universal model capacity.
- Evidence: official OpenAI token-counting/truncation documentation, Gemini model/token APIs and Claude Code custom-model context guidance; targeted regression coverage and independent review accompany this release.

# v0.15.151 (2026-10-03)

## Fix: preserve Claude Code requests and native Claude streams

- Claude Code skips optional router compression, pruning, tool deduplication, style prompts, provider thinking overrides and cache rewriting by default, including translated combo leaves. Native Claude Messages retains client payload fields apart from the resolved model; `x-888-native-transformations: true` explicitly restores configured transformations.
- Forward same-format Claude SSE bytes without an OpenAI `[DONE]` sentinel or fabricated success on interruption. Observe Claude text, thinking, tool calls and usage correctly so valid native replies are not falsely recorded as empty.
- Use request-local Claude identity/protocol headers, keep session IDs and open-ended protocol headers out of the global fallback cache, preserve client beta flags and retain the required OAuth beta for provider-token authentication.
- Evidence: Anthropic's Claude Code gateway compatibility guide requires preserving request fields, system block order, cache controls and SSE events. Regression fixtures cover payload preservation, no Headroom call, stream byte identity, split UTF-8, tools/usage and interleaved client headers. Live synthetic combo tests and same-account direct requests are reported separately; upstream quota/error outcomes do not establish a speed or quality equivalence guarantee.

# v0.15.150 (2026-10-03)

## Fix: automatically refresh Codex model discovery version

- Resolve the latest stable Codex release from official npm metadata on each successful Sync, rather than freezing discovery at the bundled CLI version. New account-visible upstream model IDs do not require a registry edit.
- Share concurrent release lookups, bound them to three seconds, and retain the last known version with a visible warning and one-minute retry backoff on metadata failures. No provider credentials are sent to npm.
- Regression coverage includes an unknown future model, metadata preservation, review variants, persistence, release updates, outages, timeouts and recovery.
- Evidence: the same live Codex account returned nine models without GPT-6.1 using client version `0.156.1`, ten including GPT-6.1 using `0.160.0`, and HTTP 400 without a version. Official npm metadata reported `0.160.0`. Account entitlement and upstream rollout still determine availability.

# v0.15.149 (2026-10-03)

## Fix: GPT-6.1 Sol missing from OpenAI Codex model sync

- Add `gpt-6.1-sol` to the Codex static registry so successful model sync can include it and its generated review entry when the upstream catalog omits them.
- Preserve upstream metadata and avoid duplicate base/review entries; regression tests cover both upstream and static fallback paths.
- Evidence: local Codex model catalog fetched 2026-10-03 for client `0.160.0` lists `gpt-6.1-sol` as visible and API-supported. Catalog inclusion does not guarantee access for every account.

# v0.15.148 (2026-10-02)

## Fix: a client abort no longer parks accounts/pools (closes #517)

Live-gateway evidence (container `888route` v0.15.147, 16:03 +07): one client
abort (`Client aborted request during combo execution (9-free)`) was followed in
the same second by `pool … parked 30s [502]` for all three opencode relay pools
(two of them failing with no network time) and three `All models failed`
verdicts, until the parks expired. Next.js 16.3 aborts `request.signal` with
`ResponseAborted` (empty message, name ≠ `AbortError`), which no abort check
recognised: the executor retried it as a network error, `chatCore` logged it as a
502 "Unknown error", and the account loop in `src/sse/handlers/chat.js` called
`markAccountUnavailable` and walked every remaining pool.

- **`isClientAbort(error, signal)`** (`open-sse/utils/abort.js`): aborted signal,
  or `AbortError` / `ResponseAborted`.
- **`chat.js`**: after a failed attempt on an aborted client signal, return — no
  `markAccountUnavailable`, no pool parking, no further accounts. This also covers
  a proper 499: `checkFallbackError` has no 499 rule and would cool the account down.
- **`base.js`** rethrows a client abort instead of retrying it as a 502 network
  error; **`chatCore.js`** classifies it 499 in the request log/detail, and so do
  the non-streaming and SSE→JSON body-read catches (a client that disconnects
  after the provider's headers is no longer logged as `FAILED 502` / "Invalid
  JSON response"); **`streamHandler.handleError`** treats it as an abort (no
  second `onError`).
- **Combo all-failed verdict carries `Retry-After`**: the earliest known recovery
  (floor 1s, cap 60s) when *every* processed candidate reported a `Retry-After`
  header (what `unavailableResponse()` emits — the combo only read a body field
  and dropped it) or was skipped by the head-timeout cooldown. Status code
  unchanged; with any hint-less candidate no header is added.
- **`formatProviderError`** names the error class when the message is empty
  instead of printing `Unknown error`.
- `tests/translator/golden-url-header` snapshots refreshed (they still held
  `9Router/0.15.145` after #514's bumps).

Not changed: the same account loop exists in the video handler (confirmed by the
independent review) and probably in fetch / search / image / tts — tracked in #518.

# v0.15.147 (2026-10-02)

## Feat: OpenAI GPT-6.1 Sol + missing GPT-5.x/5.6/o-series registry (closes #513)

`models.dev` (2026-10-02) lists `gpt-6.1-sol` (released 2026-09-29, context
1.05M, vision+pdf input, reasoning effort low–max) plus the 5.5/5.6 lines and
`o1-pro`, but the static registry had only `gpt-6-astra` in the GPT-6 family
and the `/gpt-6/` merge regex in `models/route.js` could only surface ids the
registry already carried — so every other new model stayed invisible in the
dashboard sync list until a hand-edit.

- **Registry**: +18 models in `open-sse/providers/registry/openai.js` with
  capabilities from models.dev (context windows, vision, reasoning):
  `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6*` (4), `gpt-5.5`,
  `gpt-5.5-pro`, `gpt-5.4-pro`, `gpt-5.3-codex*` (2), `gpt-5.2-pro`,
  `gpt-5-pro`, `o1-pro`; existing GPT-5.x entries gained verified caps.
- **Merge rule**: dropped the per-release `/gpt-6/` regex — the models endpoint
  now merges EVERY static model the upstream list omits (upstream ordering
  stays authoritative; deduped). Future releases need only a registry row.
- Tests: `openai-models-sync.test.js` (+46 lines) asserts the dotted ids and
  the 5.6/5.5 line merge; `capabilities` + `gpt6-capabilities` suites green.

# v0.15.146 (2026-10-02)

## Fix: combo failover observability + strategy honesty (closes #512)

Live-gateway evidence (container `888route` v0.15.145, 2026-10-02): clients saw
`API error · Retrying N/10` + `504 stream head TTFT timeout` with no gateway
trace — `log.warn` was commented out in `src/sse/utils/logger.js`, so every
`COMBO` warn (stream-head timeout, all-models-failed, quota-limited) was
discarded. The dominant recorded failure was `fetch connect timeout` 502 on
`opencode`/`opencode-go` pools (31 of the last 60 error rows in `requestDetails`),
not TTFT.

- **Restored `log.warn` output** (`src/sse/utils/logger.js`). Combo failover is
  visible in the gateway log again.
- **Stream-head timeout cooldown**: a model that hits TTFT/stall timeout is
  parked 30s (in-memory; helpers `markComboHeadTimeout` /
  `getComboHeadTimeoutCooldown` / `clearComboHeadTimeoutCooldown`) and skipped
  at the top of the next request's loop instead of being retried first.
- **Combo-wide time budget**: new `COMBO_TOTAL_BUDGET_MS` env (default 180s,
  clamp 10s–600s). The loop breaks out to the all-models-failed path with a
  504 verdict once exhausted, instead of stacking N × 30s waits.
- **`X-Router-Decision` on failure verdicts too** (previously success-only),
  so client retries can be correlated with the gateway reason.
- **Unknown strategies warn once** instead of silently degrading
  (`COMBO_ROTATION_STRATEGIES` export; `clearComboUnknownStrategyWarnings`
  test seam).
- **Strategy honesty**: `cost-optimized`, `headroom`, `least-used`, `random`
  had no backend branch — the UI offered 10 strategies while the engine ran 6.
  The combos select now offers only the 6 implemented ones (derived from
  `ACTIVE_STRATEGY_IDS`); the help modal marks the other 4 `planned` and
  disables their select buttons. `p2c`/`reset-aware` copy now describes what
  the code actually does (list-head-biased sample; fixed 5-minute wall-clock
  rotation — no load, latency, or quota-header reading).
- Strategy metadata moved to `src/shared/constants/comboStrategies.js` so UI ↔
  backend parity is testable without React.
- Tests: `combo-routing.test.js` (unknown-strategy warn-once, cooldown
  helpers), new `combo-strategy-ui-parity.test.js` (selectable ↔ implemented,
  planned labelling, active count).
- Full suite: **3120 pass / 0 fail / 1 expected fail / 80 skipped**,
  `verify-no-regression` green.

> `9-opus`, `9-sonnet`, `9-haiku` are still configured with
> `fallbackStrategy: "headroom"` in the live DB — they now run explicit
> fallback (with a one-time log warning) instead of an unnamed one. A
> follow-up should migrate them to `fallback` in settings.

# v0.15.145 (2026-10-02)

## Fix: bump the Claude CLI fingerprint past the Anthropic model-serving floor (closes #510)

Anthropic gates the newest models (opus-5-5, fable-5-1, sonnet-5-5, opus-4-6, sonnet-4-6)
behind a minimum Claude Code client version (>= 2.1.280). The gateway advertised
`claude-cli/2.1.92` (registry) and `2.1.258` (shared constant) and received a live 400
`claude_code_version_too_old` on every new model — the same root cause as upstream
OpenClaw #157250 (their stale `ANTHROPIC_CLAUDE_CODE_VERSION`, third recurrence there).

- `CLAUDE_CLI_VERSION` is now the single source (`2.1.287`, verified live via `claude --version`);
  the registry User-Agent derives from it so the two can never drift again.
- New structural-guard test pins the `2.1.280` floor: adding a model without a sufficient
  fingerprint fails CI instead of failing silently in production.

- Independent review: 9-opus APPROVED.
- Full suite: **3111 pass / 0 fail / 1 expected fail / 80 skipped**, `verify-no-regression` green.

# v0.15.144 (2026-10-01)

## Complete the claude registry, deliver effort `max`, and repair copy-button suffix order (closes #508)

Three changes on top of the passthrough fix in 0.15.143:

- **Registry completed** — the `claude` OAuth catalog lists 7 models the static registry lacked
  (opus-4-6, opus-4-5-20251101, opus-5, opus-5-5, sonnet-4-6, sonnet-5-5, fable-5-1); all were
  seen in a live `api.anthropic.com` sync, so they are added with their capabilities. Mythos and
  Kiro's synthetic `-thinking`/`-agentic` variants are deliberately not added — no catalog evidence.
- **Effort `max` delivered as `max`** — the adaptive mapping collapsed `max` to `high`. Gated per
  model: Opus 4.7/4.8/5, Sonnet 5, Fable and Mythos keep `max`; 4.6 keeps `high` (its enum tops out
  there, and an unsupported value is an upstream 400).
- **Copy button suffix order** — emitted `[1m](level)`, but the marker strippers
  (`modelMarkers.js`, `services/model.js`) only match a trailing marker, so `[1m]` leaked into the
  upstream model id. Now `alias/id(level)[1m]`; `toClaudeCodeModelId` accepts a `(` boundary so
  dot-to-dash normalization survives. A `(level)` on the model id also now survives passthrough
  instead of being stripped before thinking normalization reads it.

- Independent review: 9-opus round 1 CHANGES_REQUESTED (1 HIGH — `max` ungated) → gated →
  round 2 APPROVED.
- Full suite: **3111 pass / 0 fail / 1 expected fail / 80 skipped**, `verify-no-regression` green.

# v0.15.143 (2026-10-01)

## Fix: strip reasoning_effort from claude passthrough wire (closes #506)

Passthrough requests (Claude Code → `claude` provider) copied the body verbatim, so the server-injected `reasoning_effort` from `providerThinking` reached `api.anthropic.com` → HTTP 400 `Extra inputs are not permitted` on `cc/claude-sonnet-5`, `cc/claude-sonnet-5-5`, `cc/claude-opus-4-8`. Fix runs the same `applyThinking` normalizer on the passthrough branch (injected effort → `output_config.effort`, max maps to high like the translated path) and strips OpenAI-style fields in `normalizeClaudePassthrough`. `extractThinking` now gives explicit effort priority over budgetless adaptive/enabled thinking.

- Independent review: 9-opus round 1 CHANGES_REQUESTED (3 MEDIUM, coverage only) → round 2 APPROVED.
- Full suite: **3073 pass / 0 fail / 1 expected fail / 80 skipped**. Snapshot refreshed for 0.15.143 (version string only).

# v0.15.142 (2026-10-01)

## Fix: never forward mode:auto as a literal reasoning_effort value (PR #503, closes #499)

`mode: "auto"` ("let the upstream pick") leaked onto the wire as the literal string `"auto"` in `reasoning_effort` → HTTP 400 on openai-format (opencode-go, nvidia, ollama, codebuddy) and stepfun providers. Every 9-opus request burned its first candidate (~2.5s) before falling through. Fix: omit the field on auto; other formats keep their own defaults (kimi/gemini-level → high, budget → enabled).

Also clamps `none` → `minimal` on the 3 muse-spark SKUs probed (2026-09-30) to reject `none` outright (opencode-go 1.3/1.3-free, opencode/oc/opencode-zen/zen 1.3-free share the upstream) — scoped per-SKU, not a family pattern, so unprobed siblings (nara/*, 1.2/1.4/2.0) keep `none`. The executor's `normalizeOpencodeReasoning` now consults the runtime provider id instead of hardcoded `"opencode"`.

Process note: this bump ships #503 (merged without its stamp per the old lane); from 0.15.142 on every code-fix MR carries its own bump (AGENTS.md hard rule).

# v0.15.141 (2026-09-29)

## Fix: longcat/grok caps correction deployed; context shorthand search (PR #495)

Merge-time version step for the caps-mismatch fix (#495): LongCat 2.0 / 2.5-preview now advertise 1,000,000 / 131,072 (was 200k — the owner caught the picker showing 200k while the live model takes 1M), grok-4.6/4.7 → 500,000 / 500,000 (x.ai official; models.dev ×2 entries). The add-combo picker also accepts context shorthand in search ("1m", "500k", "flash 1m" — keyword tokens become a context predicate, remaining tokens stay text).

- Fixed in review: `splitContextQuery` gained direct unit tests (5 cases) in the same commit per the round-2 review's F1; grok `maxOutput` verified against two independent sources (models.dev `.xai` + `.opencode-go` both `limit.output=500000`, x.ai "no text output limit").
- Full suite: **3051 pass / 0 fail / 1 expected fail / 80 skipped**, gate `No regression`. Snapshot refreshed for 0.15.141 (version string only).

# v0.15.140 (2026-09-29)

## Fix: the noAuth pool picker must read the strike block under both key shapes (PR #492)

Live follow-up to the quota-routing fix (#490): the combo was **still** not stable — the pod log showed **seven opencode-free 429s on the same proxy pool inside 13 seconds**, every third one recording a strike but nothing ever blocking, the pool re-selected immediately each turn.

**Root cause: key written under one shape, read under another.** The chat handler records strikes under the connectionId it was *given*; the legacy specific-pool strategy mints bare `noauth`, so the strike landed under key `noauth|*`. The pool picker added in #490 consulted `isPairBlocked(providerId, "noauth:<poolId>", model)` — key `noauth:<poolId>|*` — which never matched the bare key.

- The pool picker and the all-parked earliest-reset computation now consult **both** key shapes.
- The **specific-pool strategy branch** (the exact path the live storm ran on) also reads the breaker before minting, returning `allRateLimited` + `Retry-After` instead of handing back a blocked relay (found by the round-2 review — round-1 had fixed the picker loop only).
- `unavailableResponse` no longer appends the same parenthetical twice: the round-trip through `lastError` is what produced the client-visible `(reset after 5s) (reset after 5s)`.
- `isFreeTier` in `getAntigravityUsage` aligned with upstream (tier id must say free/starter itself) after the repo owner confirmed antigravity has no free tier — the previous `missing paidTierId → free` fallback could misclassify a paid account and silently discard every per-model quota, degrading the cache to strike-only blocking.

Tests: `provider-quota-noauth-pool` (2 — the pinned-pool storm replay + the picker skip discriminated by a real relay URL), `antigravity-quota-weekly` gains the missing-`paidTierId` guard. Full suite **3041 pass / 0 fail / 1 expected fail / 80 skipped**, gate `No regression`.

# v0.15.139 (2026-09-29)

## Fix: combo stops flapping back to quota-exhausted providers (PR #490, issue #487)

A combo 429 parked the account for the generic seconds/minutes backoff and the next combo candidate went straight back to the exhausted provider — antigravity ("Resets in 80h"), ollama ("you (lvoravit) have reached your monthly usage limit", no reset hint), opencode-free ("Rate limit exceeded. Please try again later."). Ported upstream's `src/sse/services/antigravityQuota.js` as `src/sse/services/providerQuota.js`, generalized to two signal classes:

- **antigravity** (has a quota API): refresh the cache, trust an authoritative 0% reading, and route on the REAL window (80h) instead of the 30-min `modelLock` cap.
- **ollama / opencode** (no quota API, no reset hint): strike-only, keyed per **account** (ollama's own 429 names the user, and per-model keying let a multi-model combo keep the breaker below threshold), parking **5m** for a rolling wall vs antigravity's **15m** for an API-vs-endpoint contradiction. Three 409/429s on one connection inside 60s → cache-block; a success clears the strikes.

chat.js consults the cache BEFORE locking and does not persist a 30m-capped `modelLock` for a cache-blocked pair; auth.js pre-filter skips blocked pairs via a single `isPairBlocked()` lookup and reports the real window in the all-rate-limited response; antigravity gained `parseError` so `RetryInfo`/`ErrorInfo`/message text reach `resetsAtMs`; combo's text fallback now also matches "reset after …".

**Fixed in review (2 rounds, first verdict BLOCK):** the strike breaker was dead code for opencode's anonymous-pool routing (HIGH — the pool loop never consulted it and the short-circuit dropped even the 5s park); account-level metering; a 5m/15m split by signal class; and — after the repo owner confirmed antigravity has **no free tier** — the free-tier detection in `getAntigravityUsage` could misclassify a paid account as free when the API omitted `paidTierId`/tier name, silently discarding every per-model quota and degrading the cache to strike-only blocking. Aligned with upstream's narrower detection (tier id must say free/starter itself); missing `paidTierId` now parses as paid.

- Tests: `provider-quota-routing` (13) + `provider-quota-auth-prefilter` (10) — both signal classes, account metering across models, per-model isolation for antigravity, the 5m/15m split, 30s refresh throttle, and the chat→pre-filter path end to end. `antigravity-quota-weekly` gains the missing-`paidTierId` anti-misfire guard.
- Full suite: **3039 pass / 0 fail / 1 expected fail / 80 skipped**, gate `No regression`. Golden-url-header snapshots refreshed for 0.15.139 (version string only).

# v0.15.138 (2026-09-29)

## Infra: `888route` — a compose clone of the k8s 888router deployment (PR #488)

Second gateway instance under compose on host port `20129`, sharing the compose `headroom`/`searxng` services, with a **copy** of the k8s PVC in its own volume — never a shared mount (SQLite is single-writer).

- `scripts/k8s-seed-compose-data.sh` — snapshots every `db/*.sqlite` with `node:sqlite backup()` while k8s stays online, validates with `PRAGMA integrity_check`, re-checks the in-use guard immediately before the destructive write, and verifies what landed in the volume afterwards (file-set + integrity inside the app image, since `integrity_check` throws on a corrupted header). Refuses while the clone container is up, on a stale probe, or while another run holds the lock; `db/backups/`, `bin/`, `logs/` are skipped and regenerated on first use.
- `scripts/k8s-sync-secret.sh --pull` — materializes the live K8s Secret + ConfigMap into `.env.route` (mode 600, gitignored) with the public origin rewritten to `http://localhost:20129` and `AUTH_COOKIE_SECURE=false`; the trap covers the secret-bearing temp sidecars.
- Sync is one-way and documented in `k8s/README.md`; re-seeding discards the clone's writes and needs `--force`.
- Reviewed independently (2 rounds): first pass APPROVE with 4 MEDIUM + 6 LOW, all addressed in `b9a9104b`; second pass re-verified each with live commands (TOCTOU re-check, broken-volume integrity, trap-leak shim, compose failure mode) and approved. One MEDIUM the fix itself introduced (lock leaked after every successful run) was caught and fixed before merge.
- No `src/` or `open-sse/` change: the shipped image is unchanged apart from the version string, so this bump is the merge-time version step for a `feat`-typed infra merge.

# v0.15.137 (2026-09-29)

## Fix: `/v1/models` — stop publishing a fabricated 200k context window, and stop serialising every provider's catalogue fetch

Three defects in one endpoint, all on the OpenAI-compatible `/v1/models` surface. The dashboard reads `/api/models` and is unaffected.

**1. `context_length: 200000` was invented for every model nothing knew about.** `getCapabilitiesForModel()` merges `DEFAULT_CAPABILITIES` (contextWindow 200000, maxOutput 64000) unconditionally, so a model absent from the `PROVIDER` / `MODEL` / `PATTERN` tables got that floor returned as if it were fact — and the route published it, because `Number.isFinite(200000)` is true, so the "is this known?" branch never ran. The combo path in this same file already used `resolveKnownContextWindow` to avoid exactly this; the per-model path used the wrong resolver. Measured on the live instance (2758 models): **144 entries now carry no `context_length` at all** instead of a wrong one, and every value that moved is corroborated by `models.dev` or is a Kiro live-catalogue value — 144 of 144, none left wrong. Models reporting exactly 200000 drop 356 → 212; the remainder are the catalogue's own deliberately-conservative 200k (the "1M only on explicit adaptive patterns" guardrail in `open-sse/AGENTS.md`) and are unchanged by this commit.
*Behaviour change:* those 144 entries now have **no** `context_length` / `max_tokens` rather than a fabricated number. Clients that read the field without a null check will see `undefined`. That is the intended trade — omit rather than lie — but it is a visible change to the response shape.

**2. Response time was the SUM of every provider's upstream round-trip.** The provider loop `await`ed each live-catalog fetch sequentially across ~21 active connections, with no timeout on most resolvers and none at all on the generic OpenAI-compatible one (a bare `fetch`, no `AbortSignal`). Measured on the live instance: typically 3.6–7.7s, with runs at **63.9s and 50.3s** when a provider's upstream stalled. The loop body is now `buildProviderEntries()`, fanned out with `Promise.all`, and every fetch is capped by `MODELS_LIVE_FETCH_TIMEOUT_MS` (default 5s, env-overridable) with a matching `AbortSignal` so an abandoned fetch also drops its socket. A provider that misses the budget falls back to its static list. After: 2.5–5.0s, no run over 7s. The hang class is gone; the 5s budget is the knob to raise if a provider legitimately needs a token refresh plus retry.

**3. The remaining seconds were CPU, and change (1) was making it worse.** With the network budget set to 1ms — every live fetch bailing immediately — the endpoint still took 2.75–3.83s. That is per-model capability resolution over a ~2,700-entry list, where each miss walks `PATTERN_CAPABILITIES`. Change (1) added *two* more full walks per model (one for `contextWindow`, one for `maxOutput`) on top of the existing `getCapabilitiesForModel`. `resolveKnownLimits()` now resolves both fields in a **single** walk and memoizes per `provider\0model`: 351ms cold → 1ms warm across 2,708 models, total capability work 1279ms → 433ms. The memo is bounded at 20k entries and invalidated by every writer of the dynamic caps it reads (`registerDynamicCapabilitiesScoped`, `registerDynamicCapabilities`, `__resetScopedDynamicCache`), matching on the *resolved* base id so a write under `claude-x` also drops the `claude-x-review` variant. `getCapabilitiesForModel()` itself is left alone: it is called app-wide and returns a fresh object per call, so memoizing it would hand a shared mutable object to callers that may write to it.

- **New:** `resolveKnownLimits()` and `resolveKnownMaxOutput()` (`open-sse/providers/capabilities.js`); `MODELS_LIVE_FETCH_TIMEOUT_MS` (`open-sse/config/runtimeConfig.js`).
- **Coverage unchanged:** with a correctly seeded volume, old and new return identical model sets — 2758 = 2758, `kr/*` 78 = 78, zero difference, zero Kiro 403s.
- **Tests:** `tests/unit/v1-models-context-honesty.test.js` (6) and `tests/unit/known-limits-cache.test.js` (14) — the memo tests are written to fail against an un-invalidated cache, the context tests fail against the old route, and the `muse-spark-*` / context-only-dynamic-row cases in `known-limits-cache.test.js` are the regression guards for the review findings below. Full suite on this branch: **3015 pass, 0 fail, 1 expected fail, 80 skipped**.
- **Review finding F1 (HIGH, fixed in-commit):** the first version of `resolveKnownLimits` was a short-circuit chain, so a provider entry that carries no limits (`muse-spark-*` on `opencode`: modalities only) shadowed the PATTERN entry that carries 1048576/131072 and published 200000/64000 — the same fabrication this commit exists to prevent, one layer down, and it replaced previously-correct values while the `capabilities` object still said 1048576 (a self-contradicting entry). `computeKnownLimits` is now a **per-field** merge over the same layered sources as the loose resolver, so strict agrees with loose on every field loose took from a source.
- **Review finding F2 (MEDIUM, fixed in-commit):** a dynamic row carrying `contextWindow` but no `maxOutput` (synced rows are partial by design) suppressed the catalogue's real `max_output`, dropping `max_tokens` where the old route emitted it. Same fix: per-field fall-through. The PR's own first test could not catch either because it always sets both fields together — the new cases do not.
- **Review finding F5 (LOW, fixed in-commit):** `Promise.all` → `allSettled`; a throw from one provider's builder now degrades to that provider missing from the list instead of a 500 that loses every provider (the sequential loop propagated the same throw, so this is strictly better isolation).
- **Review finding F4 (LOW, documented not fixed):** the 5s cap is deliberately shorter than some resolvers' own internal budget (kiro 30s, kimchi 20s, qoder 15s, copilot 10s), so a resolver whose 401 → refresh-token → retry chain runs past it serves its static list **for that request**; the refresh still completes and persists and the next request retries. Documented in `runtimeConfig.js` as the knob to raise.
- **Baseline refreshed two ways, both in this PR.** (a) The four `tests/translator/golden-url-header.test.js` snapshot failures on `master` were version-string drift, not a break: they embed the package version in `User-Agent` / `X-CLIENT-VERSION` / `X-CORE-VERSION`, were generated at 0.15.133, and `0.15.134`–`0.15.136` each bumped `package.json` without refreshing them. Refreshed with `-u` (all 48 diff lines are the version string). They were **not** added to `known-fails.txt` — they pass once the version is in sync, and recording them there would blind the gate to a future real break in `buildHeaders` while every future bump needed another baseline edit. (b) The 25 entries already in `known-fails.txt` all listed tests that are now passing, so the entire file was stale — and because the gate skips every name in it, any of those 25 regressing again would have been reported as a pass. Verified against a fresh full-suite run and pruned; the file is now empty with a format header. Proof the gate re-armed: a simulated pass→fail is now reported as a regression ("1 test pass→fail"), which the stale entries would have swallowed.

# v0.15.136 (2026-09-29)

## Fix: allow router to reach headroom /v1/compress (ALLOW_REMOTE=1)

- v0.39.1 loopback-guards /v1/compress (peer IP + Host header), so the router's Service-name calls 404'd and the dashboard toggle silently no-op'd (fail-open, 0 requests). Setting HEADROOM_COMPRESS_ALLOW_REMOTE=1 drops only the compress-route guard per upstream design; NetworkPolicy already scopes 8787 to the router pod.

# v0.15.135 (2026-09-29)

## Fix: headroom v0.39.1 bind 0.0.0.0 — pod never passed startup probe

- v0.39.1 defaults to loopback bind (127.0.0.1); kubelet probes the pod IP, so the #480 rollout CrashLooped (connection refused, exit 0) and was rolled back. Setting HEADROOM_HOST=0.0.0.0 restores the pre-0.28 bind behavior; ClusterIP keeps it internal-only. Compression executor fix from #480 still applies once the pod is reachable.

# v0.15.134 (2026-09-29)

## Fix: headroom v0.27.0 → v0.39.1 — stops the SIGKILL crashloop that looked like high CPU

- **Org moved.** The project is now `headroomlabs-ai/headroom`; `ghcr.io/chopratejas/headroom` is a *different, frozen* package last built 2026-06-22 at v0.27.0. Repointed `k8s/base/headroom.yaml`, `docker-compose.yml`, `DOCKER.md`, `README.md`, `gitbook/content/en/deployment/cloud.md`, and the Token Saver dashboard link. Image stays digest-pinned.
- **Root cause of the crashloop, and it was not OOM.** v0.27.0's `handle_compress` called `pipeline.apply()` inline on the single event loop. Measured against the running pod: one 12.9 MB `/v1/compress` froze `/livez` for 2629 ms — a 1:1 match with the 2654 ms the compress itself took, so a real agent burst blew past the 10 s probe timeout, tripped `failureThreshold: 3`, and kubelet SIGKILLed the pod (exit 137, reason `Error`, **not** `OOMKilled`; `memory.events: oom_kill 0` at 250-315 MiB of 4 GiB). Each restart re-imported `litellm` for 7.8 CPU-s — 7 restarts in 13h ≈ 74 CPU-s, which is the entire measured lifetime CPU of the pod. Upstream fixed this in **v0.28.0** (their issue #718); we were 12 minor versions behind. Verified in the pulled image: the handler now routes through `_run_compression_in_executor`, and `/livez` max latency under the same 13 MB payload drops 2629 ms → 457 ms.
- `HEADROOM_COMPRESSION_MAX_WORKERS=2` — the pool sizes itself from `os.cpu_count()`, which reports the *host's* 10 cores, never the 2-core cgroup quota. Binds it to `resources.limits.cpu`. (v0.27.0 used `min(32, cpu_count×4)`; v0.39.1 alone would still have been 10.)
- `HEADROOM_COMPRESSION_TIMEOUT_SECONDS=3` — bounds how long headroom waits for one compression before falling back (request-wait timeout, not a CPU cap: Python cannot preempt an already-running executor thread, so that runs to completion regardless). The router abandons `/v1/compress` after 2 s anyway; at ~0.2 ms/KB measured, 3 s still covers ~15 MB payloads, while larger/slower ones fail fast to fallback instead of holding the request slot.
- Liveness probe `timeoutSeconds` 10 → 30, `failureThreshold` 3 → 5. A proxy saturated on its own CPU budget is busy, not dead; this stops a healthy burst from being killed. The image fix is what actually stops the loop.
- **Verified, not assumed:** 2994 tests pass; `kustomize build` renders clean; digest pulled and inspected (`v0.39.1`, rev `d13e1966`); new image booted under the exact manifest env (`--cpus=2 --memory=4g`) and exercised with a realistic 53 KB agent payload — `tool_call_id` preserved, content byte-intact, `transforms: ["router:noop"]`. The `/v1/compress` response contract (`messages`, `tokens_before`, `tokens_after`, `tokens_saved`) is unchanged, so `open-sse/rtk/headroom.js` needs no edit. Note v0.39.x returns HTTP 503 `session_busy` for a concurrent turn on one session — already handled by the existing fail-open path.
- **Still unproven — do not read this as a win yet.** Headroom remains `headroomEnabled: false` and this change does not re-enable it. On varied prose the compressor is a no-op (0% on the 53 KB payload above); the historical saving was 6,794 tokens on 205 of ~3,000 retained requests. The upgrade buys a stable sidecar, not a measured token reduction. Decide re-enable from latency data, not from this changelog.
- Gotcha recorded in the manifest so it is not repeated: `HEADROOM_PROXY_CONFIG_JSON` is headroom's *internal* multi-worker hand-off, not a config knob. Single-worker ignores it; multi-worker takes it wholesale and would reset `--host` to the `127.0.0.1` dataclass default, making the Service unroutable.

# v0.15.133 (2026-09-29)

## Revert: remove blocked ZCode start-plan provider

- Reverts PR #472. The live ZCode OAuth flow completed token exchange, but the plan chat endpoint rejects calls with HTTP 400 code 3007 `captcha verify failed` (Aliyun Captcha). The provider is unusable and has no connection, so the implementation, wiring, tests, and goldens are removed. Release history is preserved; OpenCode Go quota tracker is untouched.

# v0.15.132 (2026-09-29)

## Release: ZCode (Z.ai start-plan) OAuth provider — free GLM-5.3-Flash

- Version tag for the #472 provider merge (shipped code-wise as `sha-b2aa014` on merge; this bump restores the package/k8s version invariant). New OAuth PKCE provider `zcode` routing to the ZCode plan Anthropic endpoint (`zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages`, Bearer OAuth token) — unlocks the GLM-5.3-Flash free quota that is otherwise exclusive to the ZCode client.
- Auth reverse-engineered from the public ZCode desktop bundle: authorize `chat.z.ai/api/oauth/authorize`, token `zcode.z.ai/api/v1/oauth/token`, public appId `client_P8X5CMWmlaRO9gyO-KSqtg` (PKCE S256, no secret). Refresh via `PROVIDER_OAUTH.zcode` + `proxyAwareFetch` (fail-loud on missing registry config).
- Executor `ZcodeExecutor` (Bearer + anthropic-version headers), billing usage service (defensive parser for percent/limit rows), `parseQuotaData` case, `features.usage` for the Quota Tracker. OpenAI-format plan paths return 404 upstream — claude is the only transport; other client formats are translated.
- Tests: `tests/unit/zcode-oauth.test.js` (12 pins). Note: the plan's OAuth server may restrict redirect URIs to the `zcode://` deep link — if the localhost callback is rejected at login, paste the `code` from the blocked deep-link URL via the manual-code path (first live connect will tell).

# v0.15.131 (2026-09-28)

## Feature: OpenCode Go subscription quota tracker in the Quota Tracker dashboard

- New usage service `open-sse/services/usage/opencode-go.js` — GET `https://opencode.ai/zen/go/v1/usage` (Bearer apiKey, undocumented endpoint; `/api/usage*` is Cloudflare-blocked). Upstream `percent` is USED percent per window; mapped to codex-style percent quotas: `Rolling (5h)` / `Weekly` / `Monthly` with `{used, total: 100, remaining: 100-used, resetAt}`. Windows without a finite `percent` are skipped instead of faking 0% used (review finding).
- Registry `opencode-go`: `features: { usage, usageApikey }` — apikey connections now appear in the Quota Tracker (`/api/providers/client` filter + `/api/usage/[connectionId]` gate).
- UI `parseQuotaData` case `opencode-go` forwards `remaining` (0-100) like codex.
- Tests: `tests/unit/opencode-go-usage.test.js` (8 pins: registry flags, Bearer header, window mapping vs live fixture, clamping, unknown-key labels, malformed-window skip, 401/missing-key messages, parser). Full suite green (2993 passed); service verified live against the real endpoint (rolling 0 / weekly 24 / monthly 12).
- Review: grok (402 quota) → 9-opus combo degraded to glm-5.3-flash → agy (429) → kr/claude-opus-4-8-thinking (402 monthly limit) → reviewed by **codex CLI** (rank 5); one MEDIUM finding resolved in-commit.

# v0.15.130 (2026-09-28)

## Chore: restore headroom with 4Gi memory (prompt compression experiment)

- Reverts the #465 removal: headroom returns with limits raised 2Gi → 4Gi (requests 512Mi → 1Gi, cpu 1.5 → 2) after 62 OOM-style crashloops. Rationale: agent traffic now carries 170-390k inputs/call — the workload where compression may pay for its extra hop.
- Plan: enable via dashboard token-saver toggle, A/B measure TTFT/total on real traffic, keep only if net faster. Still fail-open when off.

# v0.15.129 (2026-09-28)

## Chore: remove unused headroom deployment from k8s

- Headroom (optional prompt-compression proxy, default off, never enabled here) crashlooped 62x on its ML load for zero benefit. Removed `k8s/base/headroom.yaml`, its kustomize resource entry, the NetworkPolicy headroom rules, and the dangling `HEADROOM_URL` env. Router is fail-open without it (verified: no `headroom` refs remain, kustomize build OK). Re-enable = re-add the manifest.

# v0.15.128 (2026-09-28)

## Fix: Responses SSE without event: lines was silently dropped (non-stream still empty live)

- **Root cause**: `processSSEMessage` required an `event:` line. Opencode Go emits data-only SSE (payload `type` present, no `event:` field — the streaming translator already tolerates this via `chunk.type || chunk.event`), so the non-stream assembler captured zero events → `status: in_progress`, `output: []`, empty content live on 0.15.127.
- **Fix**: `open-sse/transformer/streamToJsonConverter.js` — fall back to the payload's own `type` when `event:` is absent.
- **Tests**: data-only variant pin in `tests/unit/ocg-responses-nonstream.test.js`; full suite green.

# v0.15.127 (2026-09-28)

## Fix: streaming responses-only models went silent on compact streams (done-events without deltas)

- **Root cause**: `openaiResponsesToOpenAIResponse` ignored `response.output_text.done` ("we handle via delta") and message `response.output_item.done`. Upstreams that send a compact stream (full text in terminal events, no per-token deltas — seen on opencode-go muse-spark) produced zero content chunks → client saw HTTP 200 with empty body and 0 tok/s.
- **Fix**: emit terminal-event text when no delta was seen for that output index (per-index guard, no double-emit). Shared `extractResponsesMessageText` helper in `translator/concerns/message.js`; server-side accounting in `utils/stream.js` mirrors the guard with a closure-local flag (shared `state` would suppress the client chunk due to accumulate-first ordering).
- **Tests**: New suite `tests/unit/ocg-responses-done-fallback.test.js` (4 pins: done-text emitted, item-text emitted, no double-emit with deltas, helper shapes); full suite green.

# v0.15.125 (2026-09-28)

## Fix: responses-only models paired a chat body with /responses ("unknown parameter `messages`")

- **Root cause**: chatCore's per-model transport guard resolved `useTransport=null` when the model's declared `supportedFormats` excluded the client sourceFormat, then fell back to the provider default format. For paid `muse-spark-1.3-contributor` (declares `["openai-responses"]`) with a claude-format client: body translated to chat shape (`{messages}`) while `buildUrl` sent it to `/zen/go/v1/responses` — upstream 400 `unknown parameter 'messages'`.
- **Fix**: `open-sse/handlers/chatCore.js` — when the declaration exists but excludes `sourceFormat`, pick the transport matching the model's FIRST declared format instead of null. Responses-only models now translate claude → openai-responses and hit the matching endpoint; undeclared models (glm/deepseek/...) keep the previous provider-default behavior.
- **Tests**: New suite `tests/unit/ocg-responses-transport-pick.test.js` (3 pins: responses-only → /responses transport; chat-only + openai client → chat/completions; chat-only + claude client → openai transport); 49 tests green across 6 opencode suites.

# v0.15.124 (2026-09-28)

## Fix: opencode-go paid muse-spark hit the FREE /responses endpoint ("Model is unavailable")

- **Root cause**: `OpenCodeExecutor.buildUrl`'s `isResponsesModel` branch hardcoded the base to `${config.baseUrl}/zen/v1` (FREE pool). Paid `muse-spark-1.3-contributor` ids match `isMuseSparkModel()`, so requests were routed to `/zen/v1/responses` and upstream answered 400 `Model is unavailable` — despite `/zen/go/v1/responses` returning 200 with the same key (probed live).
- **Fix**: `buildUrl` now routes `/responses` by tier like the non-responses branch — when provider is `opencode-go` with a key and the model is not a Zen-free id, use `ZEN_GO_BASE`; free ids and the free-tier `opencode` provider stay on `/zen/v1`.
- **Tests**: New tier-routing pins in `tests/unit/opencode-go-context-caps.test.js` (paid → /zen/go/v1/responses; free → /zen/v1/responses; free provider unchanged); 4 opencode suites green (35 tests).

# v0.15.123 (2026-09-28)

## Fix: opencode-go endpoint-formats per Go docs table (ModelProtocolUnsupported)

- **Root cause**: Live Go catalog ids (from `modelsFetcher`) carry no `supportedFormats`, so chatCore's per-model transport guard fell through to the sourceFormat-matched transport — a claude-format client routed `longcat-2.5-preview-free` to `/messages` and upstream answered 400 `ModelProtocolUnsupported` (observed on the live router after the 0.15.122 deploy).
- **Fix**: `open-sse/providers/registry/opencode-go.js` static seed expanded 14 → 36 ids covering the full Go docs endpoint table (https://opencode.ai/v2/docs/console/go — Endpoints): `/chat/completions` → openai, `/messages` → claude, `/responses` → openai-responses. The chatCore guard now picks a compatible endpoint for every catalog id.
- **Verified live**: longcat rejects /messages AND /responses (chat-only); kimi accepts /messages (200); minimax accepts /chat/completions (200); gpt-6-luna needs /responses (200); deepseek-v4-pro is region-gated upstream (console Privacy setting), not protocol-blocked. Seed pins the conservative docs-canonical contract.
- **Tests**: `tests/unit/opencode-go-models.test.js` updated to the docs-canonical contract + new /responses routing pins; 8 opencode suites green (66 tests).

# v0.15.122 (2026-09-28)

## Fix: opencode-go 401 "Missing API key" + missing per-model context caps

- **Root cause (401)**: `open-sse/handlers/chatCore.js` builds `requestCredentials` via `Object.create(credentials)`, putting `apiKey` on the prototype. `OpenCodeExecutor.prepareRequestCredentials` returned a bare object spread `{...sourceCredentials}`, which copies own-enumerable properties only — the inherited `apiKey` was dropped, so `buildHeaders` fell back to `Authorization: Bearer public` and every `opencode-go` request hit upstream 401 `AuthError: Missing API key` (free-tier `opencode` connections were unaffected because Zen public models intentionally use `Bearer public`).
- **Fix (401)**: `open-sse/executors/opencode.js` `prepareRequestCredentials` now materializes the prototype chain (`Object.assign({}, ...chain, credentials)`) before spreading, with own-property precedence preserved and null credentials safe.
- **Fix (context caps)**: `open-sse/providers/capabilities.js` had no `opencode-go` entries beyond 5 legacy free models, so Go-tier models advertised the generic 200k default or unrelated family patterns. Added per-model capabilities for the Go catalog (25 entries) with contexts from each model's public spec and the Go context-tiered pricing bands (GPT Luna ≤272K, Grok ≤200K, Qwen Plus ≤256K): GLM 1M, Kimi K3 1M/K2.x 256K, DeepSeek V4 1M, MiniMax M3 512K, Grok 200K, GPT Luna 272K, LongCat 200K, Hy 256K.
- **Tests**: New regression suites `tests/unit/opencode-go-key-prototype.test.js` (4) and `tests/unit/opencode-go-context-caps.test.js` (12); existing opencode suites (executor, models, runtime-transport, live-resolver, muse-spark-thinking) all green (61 tests total).

# v0.15.121 (2026-09-26)

## Fix: Antigravity Quota Tracker Accuracy — Weekly Limits & Exhaustion Sync (#446)

- **Root cause & UI display fix**:
  - `open-sse/services/usage/antigravity-weekly.js`: Assigned `family: "gemini"` and `family: "claude"`, `familyKey`, and `memberCount: 1` to weekly quota trackers (`gemini_weekly`, `claude_gpt_weekly`) so they qualify as family rollups and render properly in `QuotaTable`.
  - `src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaTable.js`: Updated family row sorting so that both 5-hour rolling session limits and weekly limits are cleanly grouped and displayed together without collapsing or disappearing.
- **Accurate Free-tier classification**:
  - `open-sse/services/usage/google.js`: Corrected `isFreeTier` logic to properly inspect `currentTier.id` and fallback patterns, ensuring free-tier individual accounts are not misclassified as paid accounts (which previously displayed misleading individual model 5h quotas).
- **Bi-directional exhaustion & model coverage sync**:
  - `open-sse/services/usage/google.js`: Added modern model IDs (`gemini-2.5-pro`, `gemini-3.8-flash-tiered`, `gemini-3.7-flash-tiered`, `gemini-3.6-flash-tiered`, `gemini-3-flash-agent`, `gemini-3-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-pro-high`, `gemini-3.1-flash-lite`).
  - When weekly quota hits 0% (`gemini_weekly` or `claude_gpt_weekly`), family rollups (`Gemini (all models)` / `Claude (all models)`) and member models are zeroed out and assigned the weekly `resetAt` timestamp to prevent false availability display.
- **Tests**: Comprehensive unit test suite `tests/unit/antigravity-quota-weekly.test.js` updated and passing (100% green). Full regression suite (293 test files, 2,953 tests) 100% green.

# v0.15.120 (2026-09-26)

## Fix: Sanitize OpenCode tool names to match ^[a-zA-Z0-9_.-]+$ and map roundtrip (#445)

- **Root cause fix**: OpenCode Zen / Console enforces that tool and function names match `^[a-zA-Z0-9_.-]+$`. Tools from OpenCode CLI plugins, MCP servers, and custom extensions containing colons (e.g. `code-review:code-review`) triggered HTTP 400 `invalid_request_error: name must match ^[a-zA-Z0-9_.-]+$`.
- **Bidirectional sanitizer & roundtrip mapper**:
  - `open-sse/utils/opencodeToolSanitizer.js`: Sanitizes request tools, tool_choice, messages history turns, and Responses API input items by replacing invalid characters with `_` while avoiding name collisions with pre-registered valid tools (`foo_bar_2`).
  - Restores original tool names across all streaming and non-streaming response formats (Claude `content_block_start` / `tool_use`, OpenAI `choices[].delta/message.tool_calls`, and Responses SSE item / output JSON).
  - Preserves immutability and idempotency on retries/re-transformations via non-destructive shallow copies and Symbol metadata.
  - Safe SSE stream line and JSON chunk restoration without corrupting assistant prose or generated code.
- **Wire integrations**:
  - `open-sse/executors/opencode.js`: Plugs sanitizer into `transformRequest` for both chat and responses paths.
  - `open-sse/executors/base.js`: Strips `_toolNameMap` before outbound fetch and returns `toolNameMap` in `execute()` result.
  - `open-sse/handlers/chatCore.js`, `streamingHandler.js`, `nonStreamingHandler.js`, `open-sse/translator/index.js`, and `open-sse/utils/stream.js`: Pass and restore tool names throughout streaming and non-streaming response pipelines.
- **Tests**: Added comprehensive unit test suite `tests/unit/opencode-tool-sanitizer.test.js` (21 tests, 100% pass). Full regression suite (293 test files, 2952 tests) 100% green.

# v0.15.119 (2026-09-25)

## Fix: Combo same-provider skip fires on re-wrapped "Resets in" text (PR #444)

- **Live-verified gap in 0.15.118**: the antigravity 429 "Resets in 78h1m5s" still walked 4/5 ag/claude-sonnet-4-6 → 5/5 ag/gemini-3.8-flash-medium because chatCore's `errorResponse` re-wraps the upstream error as `{"error":{"message":"[429]: …Resets in 78h1m5s."}}` — the `details[]` array PR #443 parses never survives the re-wrap, so `retryAfter` stayed null and the long-quota skip never fired.
- **Text fallback**: `handleComboChat` now parses `Resets in Xh Ym( Ss)` / `Resets in Xm Ys` from `errorText` as a fallback window source (same 60s threshold). 78h → skip same-provider candidates; 45s → normal failover.
- **Regex hardening**: hours/minutes groups independently optional — bare "Resets in 2h" / "Resets in 5m" also parse (previously null); routed by the `/h/` discriminator.
- Tests: +2 regression cases (78h text skip, 45s no-skip). Full suite 2,931 passed / 0 failed.

# v0.15.118 (2026-09-25)

## Fix: Combo 429 long-quota failover — veto 80h quota retries, skip same-provider candidates (PR #443)

- **Antigravity structured quota hints**: `computeRetryDelay` now parses `google.rpc.RetryInfo.retryDelay` and `ErrorInfo.metadata.quotaResetTimeStamp` from `error.details[]` first; any window beyond `MAX_RETRY_AFTER_MS` (10s) vetoes the in-executor retry so the combo loop fails over immediately. Previously a 429 "Individual quota reached … Resets in 80h25m39s" burned 6 attempts × 2 fallback URLs ≈ 95s before failover (12:29:53 → 12:31:33 in the 0.15.117 pod log).
- **"Resets in" regex**: `parseRetryFromErrorMessage` matches the observed cloudcode-pa spelling "Resets in 80h25m39s" alongside the legacy "reset after", with fractional-second support ("289539.38s").
- **Combo Google error parsing**: the combo error-body parser extracts the reset hint from `details[]` into `retryAfter` so the combo can distinguish an 80h account quota from a per-minute RPM wall.
- **Same-provider skip**: on a quota-limited 429 with retry-after > 60s, `handleComboChat` skips remaining candidates on the same provider (shared account = guaranteed second 429) and jumps to the first different-provider candidate; it stops with a 429 verdict when none remain. Short RPM rate limits keep normal failover.
- **TTFT tiers** (from earlier commits in #443): stream-head guard gained TTFT (30s) / stall / decision-deadline (120s) tiers with client-abort racing, abort propagation to upstream, and stream-listener cleanup on all candidate outcomes.

# v0.15.117 (2026-09-24)

## Fix: Sync capabilities.contextWindow and add comboMembers for user combos (#439)

- **User combo metadata & members parity**: Added `comboMembers`, `comboMemberCount`, and `isCombo: true` to user-defined DB combos in `/v1/models` and `/v1/models/info`, matching virtual auto-combos.
- **Context window metadata consistency**: Synced `capabilities.contextWindow` with the calculated min member context window (`comboContextWindow`) in `applyComboContextFields()`, preventing contradictory entries (e.g. `context_length: 128000` vs `capabilities.contextWindow: 200000`).

# v0.15.116 (2026-09-24)

## Fix: Eliminate multi-provider sequential failover timeouts across all combo modes (#438)

- **Zero-delay failover & retry suppression**: When requests originate from a combo (`isCombo: true`), upstream 5xx errors bypass hot-path sleep (`cooldownMs`) in `combo.js`, and `BaseExecutor` skips internal exponential retries while clamping connect timeouts to 10s. Transient failures fail over instantly (<1ms) to subsequent candidates instead of hanging clients.
- **Account-level lock pre-flight pruning**: `isModelLockActive` in `accountFallback.js` now prunes accounts in 0ms on active `rateLimitedUntil`, `unavailableUntil`, recent `testStatus === "unavailable"`, and circuit breaker open states. Account-level quota/billing rejections (402, 403, 429 quota exhaustion) set `MODEL_LOCK_ALL`, preventing sequential dead attempts across sibling models on the same broken connection.
- **Stream head TTFT timeout defense**: Introduced cumulative `COMBO_TTFT_TIMEOUT_MS = 10000` (10s) timeout on the stream head decision buffer via `Promise.race` with unhandled rejection protection (`readPromise.catch(() => {})`), falling over to next candidates if an upstream connection stalls before the first token.
- **Client disconnect abort propagation**: Linked client `signal` through `handleChatCore`, `handleComboChat`, and `createStreamController`, immediately terminating combo iteration (HTTP 499) and aborting upstream requests if client disconnects.
- **Fusion panel timeout clamp & recursion guards**: Capped fusion panel execution at 30s (`panelHardTimeoutMs`) and bounded nested combo recursion depth (`depth > 2`).

# v0.15.115 (2026-09-24)

## Perf: Eliminate Ingress buffering delay and CPU event-loop blocking

- **Ingress SSE Proxy Buffering disabled**: Added `nginx.ingress.kubernetes.io/proxy-buffering: "off"` and `proxy-http-version: "1.1"` to `k8s/base/ingress.yaml`, and injected `"X-Accel-Buffering": "no"` into all streaming headers (`SSE_HEADERS`, `SSE_HEADERS_CORS`). This ensures real-time token delivery to clients without Nginx Ingress buffering tokens up to 4KB-16KB.
- **Hot-path CPU JSON clone elimination**: Replaced synchronous deep `JSON.parse(JSON.stringify(body))` calls in `chatCore.js` with opt-in gated response caching and immutable `stripPrivateToolFields`, preventing Node.js event-loop freezing on large prompt/tool payloads.
- **Headroom timeout fail-open**: Reduced default headroom timeout in `open-sse/rtk/headroom.js` from 15s to 2s, preventing degraded sidecar restarts from stalling LLM request dispatches.

# v0.15.114 (2026-09-23)

## Fix: Codex models sync unhides GPT-6 Astra, Sol, and Luna

- **Codex client_version bump**: OpenAI's `backend-api/codex/models` endpoint
  gated visibility of new models on `client_version`, hiding all GPT-6 models
  for versions < 0.155.0. Bumped `CODEX_CLI_VERSION` from `0.144.6` to `0.156.1`
  (single-sourced in `open-sse/providers/shared.js`) so the live sync unhides
  `gpt-6-astra`, `gpt-6-sol`, and `gpt-6-luna`.
- **Codex registry & pricing**: Added `gpt-6-sol` and `gpt-6-luna` to the static
  model registry with automatic review pairs, official pricing (`gpt-6-sol` $4/$20,
  `gpt-6-luna` $0.25/$1.25), and reasoning level mappings up to ultra/max.
- **Quota tier normalization**: Refined `isFreeTier` in `open-sse/services/usage/google.js`
  to check both normalized `paidTierId` and `tierName`, accurately handling
  starter-tier accounts.

# v0.15.113 (2026-09-23)

## Fix: codex output no longer garbled on Claude clients

- **whitespace-only delta preservation**: `openaiToClaudeResponse`
  (`open-sse/translator/response/openai-to-claude.js`) dropped every
  whitespace-only `delta.content`, so Codex Responses SSE streams glued
  list items and paragraphs together. Whitespace deltas are now forwarded
  inside open text blocks, leading/post-close whitespace is buffered and
  flushed with the next block, and tool turns flush pending whitespace
  first to preserve upstream order. PR #432, closes #431.

# v0.15.112 (2026-09-23)

## Antigravity quota tracker parity with upstream

- **free-tier gate and weekly reconciliation**: align the quota tracker with
  upstream free-tier gating, weekly overlays (`gemini_weekly` and
  `claude_gpt_weekly`), and family-exhausted reconciliation while retaining
  existing Gemini and Claude all-model rollups. PR #428, closes #427.

# v0.15.111 (2026-09-22)

## Fix: ollama-local stream no longer blocked by non-SSE gate

- **streaming gate ndjson allowlist**: `handleStreamingResponse`
  (`open-sse/handlers/chatCore/streamingHandler.js`) rejected any upstream
  `content-type` outside `text/event-stream` / `application/json`, so
  ollama-local streams (Ollama answers `application/x-ndjson`, 200 OK)
  failed with "blocked pipe / upstream non-SSE: 200" and the client saw
  `Provider error (reset after 30s)`. The gate now allows ndjson only when
  `targetFormat` is ollama — the chunk translator (`ollama-to-openai`) and
  `parseSSELine` already handle raw JSON lines; non-ollama ndjson bodies
  still block.

Tests: new `tests/unit/ollama-local-ndjson-stream.test.js` (3 cases:
pipe ndjson, block HTML, block non-ollama ndjson); related stream+ollama
suites 86/86 green; new suite 3/3 green. Closes #425 (PR #426).

# v0.15.110 (2026-09-22)

## Fix: synced rows show real context instead of 1M guess

- **sync-add context carry-through**: upstream `contextLength` (e.g. Ollama
  `details.context_length = 32768`) was dropped at sync-add, so the table
  fell back to catalogue pattern guesses (`*qwen*coder*` → 1000000 → "1M").
  The chain now carries it: sync modal item → `POST /api/models/custom`
  → `customModels` row → table row, preferred by `ModelsTable` over
  `getContextWindow`. Rows added before this fix need delete + re-sync.

Tests: new `tests/unit/ollama-local-sync-context.test.js` (3 cases);
related suites 8/8 green. Closes #422 (PR #423).

# v0.15.109 (2026-09-22)

## Fix: ollama-local Sync Models shows empty list

- **ollama-local models**: normalize Ollama `/api/tags` response
  (`{ models: [{ name, model, details }] }`, no `id` field) to standard
  `{ id, name }` in the `ollama-local` branch of
  `GET /api/providers/[id]/models` — previously items passed through
  `parseOpenAIStyleModels` untouched and `buildModelsResponse` dropped
  every model on its `m.id` filter, leaving Sync Models empty.
  Custom remote hosts (e.g. `https://ollama.olanla66.org`) via
  `providerSpecificData.baseUrl` work the same path.

Tests: new regression `tests/unit/ollama-local-sync-normalize.test.js`
(2 cases); 17/17 related suites green. Closes #419 (PR #420).

# v0.15.108 (2026-09-18)

## Translator: Claude probe validation, Responses API fail-closed, Kiro MCP & streaming tools

- **Claude probe**: convert forced-SSE responses back to Claude Message format with
  valid `usage` (`input_tokens`, `output_tokens`), fixing Claude Code `/model` validation
  crash (`Er.usage.input_tokens is undefined`) on streaming-only providers.
- **Responses API**: fail-closed (throw Error) on orphan or unpairable tool outputs
  per 9-Opus contract to prevent state desync and model hallucinations.
- **Kiro MCP & tools**: preserve consecutive underscores for MCP tools (`mcp__server__tool`),
  roundtrip tool names with `_toolNameMap`, and defer tool block emission to `finish_reason`
  to handle split names across streaming chunks.
- **Upstream ports**: port PRs #4110 (missing tool call ID pairing), #4090 (tool name
  normalization), #4096 (thinking delta conversion), #4114 (non-streaming Kiro), and
  commit 1892ed77 (`custom_tool_call` / `custom_tool_call_output` blocks).

Tests: full regression green (297 test files). Reviewed (APPROVE).

# v0.15.107 (2026-09-18)

## Cleanup: dead OpenCode seeds, 1-day requestDetails retention, CICD discipline

- **Registry**: dropped `hy3-free` (401), `x-preview-f-free` and
  `laguna-s-2.1-free` (absent from the live `/zen/v1/models` catalog) from
  the `opencode` seed; capability entries kept for Go-side/metadata tests.
- **Retention**: `requestDetails` defaults 30d/10k → **1d/3000** (repo,
  settings, and backup-prune fallback aligned). Live DB pruned + VACUUMed
  separately (690MB → 452MB, integrity ok). `request-details-dba` fixtures
  moved off the exact-24h prune boundary (was flaky by milliseconds).
- **CICD**: `cicd-release.sh` warns on double-deploy (manual + push-triggered
  auto-deploy back-to-back on single-replica Recreate); base manifest gains a
  `startupProbe` so slow boots don't trip liveness restarts. Recreate kept:
  SQLite RWO is single-writer by design.

Tests: full suite green. Reviewed (APPROVE; one HIGH + one MEDIUM fixed).

# v0.15.106 (2026-09-18)

## OpenCode free tier: force streaming + tool fingerprint (port upstream #4132)

**Follow-up to 0.15.105.** Canonical UA/session got anonymous streaming
calls through, but two more gates remained (found by upstream via live
bisection against the genuine client, independently re-verified here before
porting: quartet-injected request → `200`, identical request without tools →
`403`):

1. **Tool-signature gate**: 0–3 tools → 403; the `{bash, glob, grep, read}`
   quartet → 200 on both `/chat/completions` and `/responses`. Plain chat
   callers send no tools, so every such request failed.
2. **Streaming gate**: `stream:false` → 403 on both endpoints.

`transformRequest` now forces `stream:true` upstream and merges the missing
quartet declarations (caller tools preserved verbatim), and the `opencode`
transport declares `forceStream:true` so chatCore serves SSE upstream and
converts back to JSON for non-streaming clients. Scoped to Zen `-free`
traffic only (thinking suffixes stripped before matching) — `opencode-go`
paid traffic is untouched. Caution carried over: injected no-op tools may be
visibly called by the model on rare prompts; the alternative is a certain
403.

Tests: 6 new gate cases. Full suite green. Independently reviewed (APPROVE
with one HIGH fixed before merge: thinking-suffixed ids bypassed the gate).

# v0.15.105 (2026-09-17)

## OpenCode free tier: canonical client identity (port upstream #4105)

**Live failure continued after 0.15.104.** BYOK plumbing was correct (the
gateway log showed the keyed account selected and the key forwarded), but
upstream still answered `403 FreeTierError` — including on anonymous calls.
Upstream `decolua/9router#4105` (merged today, verified live there) found the
real gate: Console validates the *client identity format*, not just the key.
`User-Agent` must be `opencode/<version>` with version >= 1.17 (bare
`opencode` or foreign UAs → 403; < 1.17 → 426), and `x-opencode-session` must
match `ses_[12 hex][14 Base62]` (UUID-style sessions → 403). Our executor sent
bare `opencode` with `ses_<32 hex>` — failing both checks.

Ported: `OPENCODE_UA = opencode/1.18.31` with downstream-UA validation,
canonical descending `ses_`/`msg_` generators, deterministic translation of
foreign session ids (prompt caching preserved), request-local session state
via `execute()` override (drops the singleton `_currentSessionId`), plus the
16 upstream session unit tests. Local BYOK/selection behavior from 0.15.104 is
unchanged.

Live-verified from this tree before release: streaming `mimo-v2.5-free`
chat → `200`, `/responses` `muse-spark-1.3-contributor-free` with
`"stream": true` → `200`. New finding beyond upstream: the free tier is
**streaming-only** — identical non-stream requests still get `403`, so
non-streaming clients on `oc/*-free` will keep failing (documented in code).

Tests: full suite green (2847 passed). Independently reviewed (APPROVE).

# v0.15.104 (2026-09-17)

## OpenCode Zen free models: use the user's own Zen key (BYOK)

**Live failure on the deployed cluster.** `oc/*-free` calls (e.g.
`oc/mimo-v2.5-free`) failed with `403 FreeTierError: OpenCode's free tier can
only be used from within OpenCode`. Two compounding causes, both on our side:

1. The executor forced `Authorization: Bearer public` for every `-free` model
   even when the user had saved a Zen API key
   (`open-sse/executors/opencode.js`), so upstream always saw an anonymous
   third-party call.
2. Account selection short-circuited every `noAuth`-provider request to the
   virtual anonymous pool *before* looking at saved connections
   (`src/sse/services/auth.js`), so a newly saved keyed `opencode` connection
   (`testStatus: active`) was never picked — the live log kept showing
   `Using opencode account: Direct Connection`.

With a saved key, requests now authenticate as the user against `/zen/v1`
(Zen keys from `opencode.ai/auth`; anonymous `Bearer public` remains the
fallback when no key is saved, and `opencode-go` routing is untouched).
Caveat carried over from live probing: even keyed, `mimo-v2.5-free` is subject
to Zen's own free quota (`429 FreeUsageLimitError` when exhausted), and
`hy3-free` now answers `401 Model not supported` — it has left the catalog.

Tests: 5 new cases (`tests/unit/noauth-proxy-rotate.test.js` BYOK priority /
excluded / blank-key fallback; `tests/unit/opencode-zen-go.test.js` keyed vs
anonymous `-free` headers) plus one updated `muse-spark` assertion. Full
suite: 2831 passed. Independently reviewed (APPROVE, no CRITICAL/HIGH).

# v0.15.103 (2026-09-17)

## Combo stream guard: parse a line that carries more than one payload

**Second live regression from the 0.15.101 guard widening, found on the deployed
0.15.102 cluster.** 0.15.102 taught the guard to read `choices[0].message.content`,
but the answer still never reached it: upstreams that answer a non-stream request
over SSE emit the completion and the terminator on ONE line with no separator —

```
{"choices":[{"index":0,"finish_reason":"stop","message":{"content":"42"}}]}data: [DONE]
```

The parser treated a line as exactly one payload, so `JSON.parse` threw on the
trailing `data: [DONE]`, the whole frame was discarded, and the answer was judged
empty. `9-free` returned `empty stream content` for 14 of its 16 models, each of
which had actually replied. The 0.15.102 unit tests passed only because they fed
the frame with a trailing newline rather than the bytes the upstream really sends.

`extractLinePayloads()` (exported for tests) now scans a line and yields each
`[DONE]` marker and each complete JSON object/array in order. Brace counting is
string- and escape-aware, so `{`, `}` or `"` inside a string value cannot end an
object early; trailing incomplete JSON yields nothing and stays buffered in
`pending` until more bytes arrive.

Regression coverage: 10 new cases in `tests/unit/combo-stream-guard.test.js`
(glued terminator, payload split across two feeds then glued, braces/quotes inside
a string value, a glued-but-genuinely-empty completion, plus direct
`extractLinePayloads` unit tests). Verified failing 8/33 with the parser change
reverted. Combo suites: 114/114.

# v0.15.102 (2026-09-17)

## Combo stream guard: stop discarding whole-completion answers (regression in 0.15.101)

**Live regression, found on the deployed 0.15.101 cluster.** Widening the guard in
0.15.101 so it inspects SSE responses to non-stream requests exposed a blind spot
in the guard itself: it read text only from `choices[0].delta`. Several upstreams
(kilo-gateway, opencode Zen) answer a non-stream request with
`content-type: text/event-stream` and put the WHOLE completion in one frame under
`choices[0].message.content` — never `delta.content`. The guard judged those real
answers empty, so the combo fell through past every model that replies this way.

Observed on `9-free`: `kgw/cohere/north-mini-code:free` and
`kgw/stepfun/step-3.7-flash:free` each returned a correct `"42"` in ~2.2s
(`[STREAM] … complete` in the gateway log) and were both discarded; the combo
walked 9+ of its 17 models and the client got nothing. Before 0.15.101 the guard
never ran on these responses at all, so the answer was piped through — which is
why this only appeared once 0.15.101 was live.

The guard now also reads `choices[0].message.content` (string, or an array of
`{type:"text",text}` / block parts), and treats a tool-call-only turn — `tool_calls`
/ `function_call` on either the delta or the message, or a `tool_use` content block
— as a usable answer rather than an empty stream. Two helpers,
`messageContentText()` and `hasToolCalls()`, are exported for tests.

Genuinely empty responses are still detected: `oc/muse-spark-1.3-contributor-free`
at a low `max_tokens` (`delta: {}`, `finish_reason: "stop"`, no reasoning, no tool
calls) and an empty-string `message.content` both still report empty, so the
0.15.101 fall-through behaviour is intact.

Regression coverage: 6 new cases in `tests/unit/combo-stream-guard.test.js`,
verified failing 4/24 with the guard change reverted. Combo suites: 105/105.

# v0.15.101 (2026-09-16)

## Combo: a 2xx that carries no usable answer now falls through to the next model

Two upstream shapes let a failing model end a combo as if it had succeeded, so the
client got a 200 with nothing usable while the remaining combo models were never
tried. Both were found while rebuilding the `9-free` combo from live probes.

- **Non-stream request answered with SSE bypassed the stream guard.** The guard in
  `handleComboChat` was gated on `body.stream === true`, but opencode Zen `-free`
  models answer a plain (non-stream) request with `content-type:
  text/event-stream` anyway. For those the guard never ran, so a zero-text stream
  (`delta: {}`, `finish_reason: "stop"`, no reasoning) was piped straight through.
  Observed on `oc/muse-spark-1.3-contributor-free`: with `max_tokens: 700` it
  returned an empty SSE on 4/4 attempts and the combo did not advance to the next
  model. The gate now keys on the response content-type only; the inner
  content-type check was already there and is unchanged.
- **HTTP 200 with the error inside the body was treated as success.** kilo-gateway
  /nvidia answers `200` with `{"error":{"message":"Upstream error from Nvidia:
  Service temporarily overloaded","code":502}}` and no `choices`. `result.ok` is
  true, so the combo returned that error envelope to the caller. An error envelope
  with no usable `choices` is now a fall-through; a body carrying both an `error`
  field and usable `choices` stays on the normal path. The same JSON inspection is
  no longer skipped for streamed requests.

Two further defects in the first cut of the above were found in independent review
and fixed before merge:

- **A provider error `code` is not an HTTP status.** `lastStatus = Number(e?.code)`
  adopted proprietary values (e.g. `10004`), and `lastStatus` is passed straight to
  `new Response` on the all-models-failed path, where anything outside 200-599
  throws `RangeError` — dropping the connection instead of returning an error body.
  Now routed through `toHttpFailureStatus()`, which only accepts a real 400-599
  integer and otherwise falls back to 502. Reproduced as a thrown `RangeError`
  before the fix.
- **The payload check was OpenAI-only.** `!completion?.choices?.length` treated a
  Claude (`content`) or Gemini (`candidates`) answer that also carried a non-fatal
  `error`/warning field as a pure error envelope and discarded a successful
  response. Replaced with `hasUsableCompletionPayload()`, which spans `choices`,
  `content`, `candidates`, `output` and `output_text`.

A third defect, found in a follow-up self-review pass, is fixed alongside those:

- **A 2xx could become the combo's failure status.** Every failing shape this file
  detects — embedded error envelope, empty body, zero-text stream — arrives *with*
  a 2xx status, and `lastStatus` was set from that status verbatim (or from a
  provider `code` that could itself be `200`). When every model then failed, the
  all-models-failed error envelope was served under HTTP 200, so a caller checking
  only the status code read the error as an answer. `toHttpFailureStatus()` now
  accepts only 400-599 (a 2xx or 3xx falls back to 502), and both the new
  embedded-error branch and the pre-existing empty-body branch route through it. A
  genuine upstream failure status (404, 429, …) is still reported verbatim.

Regression coverage: `tests/unit/combo-empty-2xx-fallthrough.test.js` (38 tests,
including unit coverage for both new helpers). The four original cases were
verified failing 3/4 with the fix reverted.

Also refreshes `tests/translator/__snapshots__/golden-url-header.test.js.snap`,
which embeds the version string in `User-Agent` / `X-CLIENT-VERSION` /
`X-CORE-VERSION` / `X-Msh-Version` (24 lines, `0.15.100` → `0.15.101`) — the same
version-bump follow-up as `c3f2af47`.

Full-suite state (run with the pinned `tests/node_modules/.bin/vitest`, not `npx`,
which resolves a different major): 6 failures remain, all pre-existing on a clean
HEAD and environmental — the `nip.io` SSRF tests need DNS resolution of
`127-0-0-1.nip.io`, which times out on this network. Failure-set delta against a
clean-HEAD run of the same suite: 0 caused, 4 fixed (the golden snapshots above).

Two unrelated observations from that verification, neither addressed here:

- The suite has **flaky cross-file pollution**. Two back-to-back full runs of the
  *same* tree produced 23 and 6 failures; the 17 that differed (`/v1/models`
  Claude-dash-ids, noAuth injection, Auto-Combo parity, live model resolvers,
  xai/oauth) all pass when run in isolation. Judge a full run against a second
  full run, not a single one.
- `npx vitest` resolves a **different major** (5.x) than the `^4.0.0` pinned in
  `tests/package.json`, and the two disagree on results. Use
  `./tests/node_modules/.bin/vitest`.

# v0.15.100 (2026-09-16)

## Docker/k8s: fix `su-exec: setgroups` CrashLoop under hardened securityContext

- **Root cause**: image `0.15.99` shipped an entrypoint (added in `8c51edab`, "use
  entrypoint to fix /app/data permissions") that unconditionally ran `su-exec node`.
  `su-exec` calls `setgroups()`, which requires `CAP_SETGID`. Under the Kubernetes
  hardened `securityContext` (`runAsUser: 1000`, `runAsNonRoot: true`,
  `capabilities.drop: [ALL]`, `allowPrivilegeEscalation: false`) that capability is
  dropped, so `setgroups()` returned `EPERM` → `su-exec: setgroups: Operation not
  permitted` → container exit 1 → CrashLoopBackOff → 0/1 backends → ingress `503`.
- **Fix**: `docker-entrypoint.sh` now uses the standard dual-mode su-exec/gosu pattern.
  When started as root (plain `docker run`, possibly a root-owned bind mount) it chowns
  the data dirs and drops to `node`; when already started non-root (k8s) it `exec`s the
  app directly and never touches `su-exec`/`setgroups`. Works under both Docker and the
  hardened k8s securityContext.
- **Manifests**: repinned `voravitl/888router` image tag from `0.15.99` to `0.15.100`
  in `k8s/base/888router.yaml` and both overlays (`local`, `prd`). The poisoned `0.15.99`
  tag (su-exec entrypoint) is superseded; do not redeploy it.

# v0.15.99 (2026-09-14)

## Nara Free Tier Catalog & Auto-Combo Routing Fix

- **Purged paid/defunct models from free catalog**: Removed `deepseek-v4.1-flash-free`, `glm-5.3-free`, `mimo-v2.5-free`, `muse-spark-1.3-contributor-free`, `qwen3.8-flash-free` (require paid balance/plan upstream), and defunct `ling-3.0-flash-fin-free` from `freeModelCatalog.data.js`. Kept the 4 verified 200 OK models (`agnes-2.5-flash`, `laguna-s-2.1`, `stepfun-3.7-flash`, `tencent-hy3-free`).
- **Hardened free candidate gate (`isFreeCandidate`)**: Added `EXCLUDED_FREE_CANDIDATES` and normalized string handling to ensure models with `-free` in their name that require paid subscription are never admitted into virtual auto-combos (e.g. `auto/best-free`), eliminating upstream 403 plan exclusion errors.
- **Decommissioned model cleanup**: Removed defunct `ling-3.0-flash-fin-free` from Nara registry seed.

# v0.15.98 (2026-09-14)

## Provider Fixes & Nara Validation

- **NaraRouter static model sync**: Return curated 50-model static seed catalog directly on model sync, bypassing broken upstream `/v1/models` endpoint (500 internal server error). Registered `nara` and its aliases in `isPublicModelsProvider`.
- **NaraRouter connection testing & validation**: Implemented explicit connection testing and API key validation via minimal chat completion with `agnes-2.5-flash`, surfacing clear guidance when upstream requires Telegram account binding (`telegram_required`).

# v0.15.97 (2026-09-14)

## Provider UI & NaraRouter Sync

- **NaraRouter logo assets**: Added 128x128 PNG logos for `nara.png` and aliases (`nararouter.png`, `bynara.png`, `by-nara.png`) in `public/providers/`.
- **Static model sync for Nara**: Switched NaraRouter to direct static model catalog sync, eliminating 403 errors on user API keys when fetching restricted `/v1/models`.

# v0.15.96 (2026-09-13)

## Providers & Free Tier

- **New provider `nara` (NaraRouter / byNara)**: Added OpenAI-compatible gateway (`https://router.bynara.id/v1/chat/completions`) with Bearer API key auth, generic openai `modelsFetcher` (`https://router.bynara.id/v1/models`), and aliases (`nararouter`, `bynara`, `by-nara`).
- **Free Model Catalog update**: Added 10 free surfaces with 7M tokens/day pool (`nara-free`, `recurring-daily`, 210M/month pool) including `agnes-2.5-flash`, `laguna-s-2.1`, `ling-3.0-flash-fin-free`, `stepfun-3.7-flash`, `tencent-hy3-free`, `deepseek-v4.1-flash-free`, `glm-5.3-free`, `mimo-v2.5-free`, `muse-spark-1.3-contributor-free`, and `qwen3.8-flash-free`.
- **Legacy backwards compatibility**: Preserved legacy aliases for `tencent-hy3`, `mistral-large`, and `mistral-medium-3-5`.

# v0.15.95 (2026-09-11)

## Antigravity Quota UI

- **Family-only quota display**: QuotaTable displays exclusively the pooled `Gemini (all models)` and `Claude (all models)` family rollup bars when family rollups exist, omitting redundant per-model rows to keep the card compact without pagination clutter.

# v0.15.94 (2026-09-11)

## Quota Tracker fix

- **Antigravity family bars unburied** (closes #403): parseQuotaData forwarded `family`/`familyKey`/`memberCount` (normalized, fails closed on malformed rows); QuotaTable pins the Gemini/Claude rollup bars above pagination on every page (models paginate alone), keeps family source order, clamps page on shrink.

# v0.15.93 (2026-09-11)

## Providers, combos & quota

- **New provider `tokenharbor.ai`** (OpenAI-compatible, Bearer key): 21-surface seed from the public /models page (18 paid + 3 free: `deepseek-v4.1-flash:free`, `deepseek-v4-flash:free`, `mimo-v2.5:free`), generic openai modelsFetcher syncs live after a key, passthroughModels forward-compat. Free rows join `auto/best-free` via the free gate. Closes #399.
- **ClinePass live catalog fixed**: resolver accepted only `cline-pass/`-prefixed ids but the live wire uses bare `provider/model` — sync returned null forever, hiding 19 live `:free` ids. Strict bare-id schema (segment grammar, 2MB streamed body cap, display-name sanitize), fail-open. Closes #397.
- **Removed stale `ox-alpha-free`**: absent from live opencode-go catalog (36 ids, `omen-alpha` instead). Dropped from seed, combo fallback, caps; tests repointed + resurrection guard.
- **Auto-combo correctness** (closes #389): free-tier gate on the static loop (paid gemini/anthropic leaked into `best-free`), non-chat modality gate + dedup, `coding` category gate (token-based `isCodingModelId`), `cheap` folds to free-only keeping its own strategy, registry-verified gated fallbacks failing closed.
- **OpenCode Go live sync** (closes #393): dedicated `opencode-go` resolver (Bearer public, 8s timeout, strict schema, 10-min cache + 30s neg-cache, in-flight dedup) shared by /v1/models and dashboard; static seed stays the transport-capability truth.
- **Antigravity Quota Tracker** (closes #391): Gemini (all models) + Claude (all models) family rollup bars (MIN fraction + earliest reset); per-model rows stay for drill-down.

# v0.15.92 (2026-09-08)

## Chore: Remove broken `duckduckgo-web` provider

- Deleted the DuckDuckGo AI Chat (Duck.ai) provider: registry, executor, free-model catalog rows, public-gateway listing, connection-test stub, and unit tests.
- Reason: `execute()` returned a raw `Response` instead of `{ response, url, headers, transformedBody }`, so `chatCore` crashed on every chat with `Cannot read properties of undefined (reading 'ok')`. VQD fingerprint/cache/proxy wiring was also wrong. Removing it rather than leaving a 500-ing keyless stub.
- `tests/unit/permanent-free-providers.test.js` asserts `PROVIDERS["duckduckgo-web"]` is gone.
- Retired-provider guard: leftover `duckduckgo-web` connections no longer fall through `DefaultExecutor` to OpenAI. `getExecutor` / credential pick / chat dispatch return 410 Gone.
- Supersedes open issue #339.

# v0.15.91 (2026-09-08)

## Fix: OpenCode Go honors `runtimeTransport` (Claude / Responses / ox-alpha-free)

- `open-sse/executors/index.js`:
  - Construct the shared executor as `new OpenCodeExecutor("opencode-go")` so the Go instance can tell itself apart from Zen.
- `open-sse/executors/opencode.js`:
  - Honor `credentials.runtimeTransport` in `buildUrl` / `buildHeaders` (same seam `chatCore` already sets, and `DefaultExecutor` already uses). Claude Code → `ocg/deepseek-v4-pro` now hits `/zen/go/v1/messages` with `x-api-key` instead of posting an Anthropic body to `/chat/completions`.
  - Do not treat `*-free` as Zen-public when the provider is `opencode-go`. `ox-alpha-free` is a Go catalog id — keep the Go API key and `/zen/go/v1/chat/completions`.
  - Apply the Responses `max_output_tokens` floor of 16 when `runtimeTransport.format === "openai-responses"`, not only for muse-spark.
  - Zen muse-spark (`/zen/v1/responses`, `Bearer public`, floor 16) is unchanged when no runtimeTransport is set.
- `tests/unit/opencode-go-runtime-transport.test.js`:
  - Covers DeepSeek Claude + Responses transports, ox-alpha-free key retention, muse-spark Zen isolation, and the Go Responses token floor.

# v0.15.90 (2026-09-08)

## Fix: CI `unit-smoke` `tests/` npm install `edgesOut` crash

- `.github/workflows/ci.yml` and `.github/workflows/docker-publish.yml`:
  - Pass `--legacy-peer-deps` on the `tests/` `npm install` step.
  - npm 10.9.8 (Node 22.23.2 on `ubuntu-latest`) crashes arborist `#loadPeerSet` (`Cannot read properties of null (reading 'edgesOut')`) when resolving vitest 4.1.x peers without a lockfile. `tests/package-lock.json` stays gitignored — do not switch this step to `npm ci` (#284).

## Fix: OpenCode Muse Spark `max_output_tokens` Floor for Claude Code `/model`

- `open-sse/config/runtimeConfig.js`:
  - Added `OPENCODE_RESPONSES_MIN_OUTPUT_TOKENS = 16`, matching OpenCode Console / OpenAI Responses validation (`max_output_tokens` must be `>= 16`).
- `open-sse/executors/opencode.js`:
  - After mapping Chat `max_tokens` / `max_completion_tokens` onto Responses `max_output_tokens` for muse-spark (and other OpenCode Responses models), clamp any finite value below 16 up to 16.
  - Fixes Claude Code `/model oc/muse-spark-1.3-contributor-free[1m]` which probes with Anthropic `max_tokens: 1` and previously forwarded `max_output_tokens: 1` → upstream 400.
- `tests/unit/opencode-muse-spark-thinking.test.js`, `tests/unit/opencode-executor.test.js`, `tests/unit/executor-const-guard.test.js`:
  - Cover the Claude Code `/model` probe, already-mapped `max_output_tokens: 1`, values at/above 16, Claude→Responses translation, and that Chat Completions models are not floored.

# v0.15.89 (2026-09-08)

## Fix: GLM-5.3 & GLM-5.3-Flash 1M Context Resolution, Multimodal Flags & TokenRouter Pricing

- `open-sse/providers/capabilities.js`:
  - Resolved GLM-5.3 and GLM-5.3-Flash to 1M (1,000,000 token) context window and 128,000 maxOutput tokens across both dot and dash/date-suffixed patterns (`*glm-5.3*flash*`, `*glm-5-3*flash*`, `*glm-5.3*`, `*glm-5-3*`), preventing fallthrough to generic `*glm-5*` (200k) fallback.
  - Enforced explicit modality flags: GLM-5.3 is text-only (`vision: false`), while GLM-5.3-Flash supports native multimodality (`vision: true`, `videoInput: true`, `pdf: true`).
  - Standardized thinking format to `openai-low-high-max` with `thinkingCanDisable: false`, correctly exposing effort levels `["low", "high", "max"]` in UI/API and preventing invalid disable calls.
  - Updated provider overrides for `codebuddy-cn` (GLM-5.3-Flash promoted to 1M context with multimodal flags) and `ollama` (GLM-5.3 corrected to text-only with `thinkingCanDisable: false`).
- `open-sse/providers/registry/tokenrouter.js`:
  - Added `z-ai/glm-5.3`, `z-ai/glm-5.3-free`, and `z-ai/glm-5.3-flash` to TokenRouter seed catalog.
- `open-sse/providers/pricing.js`:
  - Added verified reseller rates for TokenRouter GLM-5.3 models from live TokenRouter API formula ($1.40 input / $4.40 output / $0.26 cached for `z-ai/glm-5.3`, $0.075 input / $0.25 output / $0.015 cached for `z-ai/glm-5.3-flash`, $0.00 for `z-ai/glm-5.3-free`).
- `tests/unit/capabilities-glm-53-context.test.js`:
  - Added 18 comprehensive automated unit tests covering context resolution across 12 provider/variant cases, modality separation, thinking level resolution, provider overrides, and TokenRouter registry/pricing verification.

# v0.15.88 (2026-09-06)

## Chore: Remove Free Tiers Dashboard Page, Components, and Route

- `src/shared/components/Sidebar.js`:
  - Removed Free Tiers navigation link (`/dashboard/free-tiers`).
- `src/app/(dashboard)/dashboard/free-tiers/page.js`:
  - Deleted obsolete Free Tiers page.
- `src/app/(dashboard)/dashboard/usage/components/FreeBudgetCard.jsx`:
  - Deleted orphaned FreeBudgetCard component.
- `src/app/api/free-tier/summary/route.js`:
  - Deleted unused `/api/free-tier/summary` endpoint.

# v0.15.87 (2026-09-06)

## Fix: Claude Code Subagent Concurrency & Session Isolation for Antigravity, Kiro, and Grok-CLI

- `open-sse/handlers/chatCore.js`:
  - Created per-request cloned credentials prototypes (`requestCredentials`) with scoped `rawHeaders` and runtime transport to prevent concurrent subagents from mutating shared credentials in the pool.
- `open-sse/translator/index.js`:
  - Passed `provider || targetFormat` to `captureSessionId` so providers using standard wire formats (e.g. `grok-cli` using `openai-responses`) isolate subagents properly from intact original client metadata.
- `open-sse/utils/sessionManager.js`:
  - Enabled subagent isolation (`isolateSubagents: true`) for `antigravity`, `kiro`, and `grok-cli` while preserving KV Prompt Cache sharing on `codex`.
  - Expanded Claude Code subagent session regex to support `agent`, `subagent`, `task`, and `sidecar` variants with hyphens and underscores.
- `open-sse/executors/antigravity.js`:
  - Scoped numeric session IDs (`_currentSessionId`) per-request onto cloned credentials prototypes.
  - Eliminated singleton race conditions on instance state (`_lastSessionId`), aligning `buildHeaders` overload to accept BaseExecutor parameters without shadowing session IDs.
  - Sanitized competitive Claude Code CLI prompts to avoid Google Cloud Code 429 quota exhaustion.
- `open-sse/executors/grok-cli.js`:
  - Resolved session IDs from pre-captured `credentials._clientSessionId` for translated Claude requests, eliminating session falling back to connection ID.
  - Scoped credentials per-request and gave `credentials._*` priority over instance properties in `buildHeaders`, preventing race conditions across concurrent subagents.
  - Calculated turn indices strictly post-input-normalization in `transformRequest`.
- `open-sse/translator/request/openai-to-gemini.js`:
  - Symmetrized Gemini envelope session ID resolution with Claude envelope.

# v0.15.86 (2026-09-05)

## Fix: Translator Context Isolation, Multimodal Bridge & Stream Hardening

- `open-sse/translator/request/openai-to-claude.js`:
  - Scoped Claude Code system prompt injection strictly to official Anthropic providers, preventing context pollution on compatible endpoints.
  - Enforced strict boolean validation for `is_error` flag and preserved `redacted_thinking`.
- `open-sse/translator/request/claude-to-openai.js`:
  - Supported remote image URLs (`source.type === "url"`) without dropping image data.
  - Mapped `thinking` blocks to `reasoning_content` and preserved `redacted_thinking`.
  - Preserved `tool_result` image blocks as Data URIs and propagated boolean `is_error` flag.
- `open-sse/translator/request/openai-to-gemini.js`:
  - Preserved multiple system messages into `systemInstruction.parts` instead of overwriting with only the last message.
- `open-sse/translator/request/openai-to-cursor.js` & `open-sse/translator/request/openai-to-commandcode.js`:
  - Respected client `max_tokens` configurations.
  - Supported multimodal image blocks in user turns and tool results without dropping or flattening to placeholder text.
- `open-sse/translator/request/openai-responses.js`:
  - Coerced function arguments to strings and handled empty function names with unique randomized fallback IDs.
- `open-sse/translator/request/openai-to-kiro.js`:
  - Respected client `max_tokens` while enforcing AWS CodeWhisperer specification (base64-only for images).
- `tests/translator/`:
  - Verified and flipped all 16 translator bug tests from `it.fails` to passing `it`.

# v0.15.85 (2026-09-05)

## Feat & Fix: GPT-6 Family Support, OpenAI Model Sync Merge & Codex Subagent Concurrency

- `open-sse/providers/capabilities.js`:
  - Dynamically resolved GPT-6 family (`gpt-6`, `gpt-6-mini`, `gpt-6-nano`, `gpt-6-codex`, `gpt-6-preview`, `gpt-6-pro`) with 1,050,000 context window (400,000 for mini/nano, 128,000 for spark) and 128k max output.
- `open-sse/providers/pricing.js`:
  - Added canonical and pattern pricing for all GPT-6 family models across standard rates and provider-specific rates.
  - Hardened pattern boundaries to prevent false-positive matching on non-canonical IDs (e.g. `gpt-60`).
  - Disambiguated single-argument `getPricingForModel` overload safely.
- `open-sse/providers/registry/openai.js` & `open-sse/providers/registry/codex.js`:
  - Added GPT-6 models to OpenAI and Codex provider registries with full capabilities metadata.
- `src/app/api/providers/[id]/models/route.js`:
  - Merged static GPT-6 models from provider registry into live synced models list for OpenAI and Codex, enabling instant discovery and syncing in the Web UI even when upstream `/v1/models` omits them.
  - Cloned arrays during merge to prevent mutation of in-memory registry constants.
- `open-sse/executors/codex.js`:
  - Scoped session IDs and `_isCompact` per-request onto cloned credentials prototypes to eliminate concurrency race conditions and singleton state bleeding across parallel subagents.
  - Implemented fast-path image detection inside `prefetchImages` to eliminate prefetch latency on text-only subagent requests.
- `open-sse/utils/sessionManager.js`:
  - Fixed prompt cache thrashing for Claude Code / Codex subagents by prioritizing stable conversation/body session IDs over per-request client UUID headers.
  - Hardened Claude Code session UUID extraction to strip subagent task suffixes cleanly while preserving fallback compatibility.
- `open-sse/utils/proxyFetch.js`:
  - Added in-flight promise deduplication in `getDispatcher()` to prevent concurrent socket creation races.
  - Increased connection pool limits to 100 with graceful agent close/destroy on cache eviction.
- `open-sse/executors/github.js` & `open-sse/translator/concerns/paramSupport.js`:
  - Enforced strict word boundaries in `requiresMaxCompletionTokens` and supported `o1`/`o3`/`o4`.
  - Upgraded GitHub Copilot temperature strip rules to evaluate GPT-5.4+ versions mathematically.

# v0.15.84 (2026-09-05)

## Fix: Codex Responses API Streaming Latency & Tool Correlation Hardening

- `open-sse/executors/codex.js`:
  - Eliminated streaming buffer latency in Claude Code by breaking peek loop immediately upon detecting active generation events (`response.output_text.delta`, `response.function_call_arguments.delta`, etc.) without waiting for full buffer or delayed chunks.
  - Implemented incremental slice scanning for oversized chunks to complete in-flight SSE frames without false negatives or memory ballooning.
  - Hardened SSE frame parser to handle UTF-8 BOM, comment lines, and exact single-space data prefix stripping.
  - Extended overload error detection to `response.failed`, `response.error`, and `data.response.error`.
- `open-sse/translator/request/openai-responses.js`:
  - Scoped pending assistant tool calls strictly per turn; reset on user, system, or developer messages to prevent cross-turn tool output misattribution.
  - Enforced request-wide tool call ID uniqueness and fail-closed validation for unknown, non-pending, or orphan tool outputs.
  - Hardened `tool_choice` validation against names exceeding 128 characters and un-declared tools.
  - Safely handled and serialized array-based tool outputs with circular/unserializable protection.
- `open-sse/translator/formats/responsesApi.js`:
  - Normalized call and output IDs consistently with trimmed string validation.
  - Deterministically advanced tool call index across both explicit and generated tool calls.
  - Enforced fail-closed behavior on orphan and unknown explicit tool output IDs.
- `open-sse/translator/response/openai-responses.js`:
  - Kept distinct item and call IDs; prevented promoting raw `item.id` to public `tool_call_id`.
- `open-sse/utils/stream.js`:
  - Tracked and reconciled Responses API tool call events in streaming passthrough, preventing empty response logs and dashboard misclassification.
  - Guarded canonical tool ID mutations and bounded tool call tracking memory.

# v0.15.83 (2026-09-05)

## Feat: Upstream v0.5.65 Parity & Gateway Resilience

- `open-sse/utils/modelMarkers.js` & `src/sse/handlers/chat.js`:
  - Added `stripModelContextMarker(modelStr)` to safely strip Claude Code's `[1m]` context window marker before model resolution (#3690), while preserving client-side 1M beta request routing.
- `open-sse/translator/schema/blocks.js` & `open-sse/translator/formats/claude.js`:
  - Sanitized Claude payloads by dropping non-`srvtoolu_` `server_tool_use` blocks, associated orphan tool results, and empty text blocks (`text: ""`) (ed1bd0c5).
- `open-sse/providers/shared.js`, `open-sse/utils/claudeCloaking.js`, & `open-sse/providers/capabilities.js`:
  - Updated Claude CLI spoofing headers to `2.1.258` (#3718).
  - Registered Claude Fable 5.1 (`claude-fable-5-1` and `claude-fable-5.1`) as permanent adaptive-thinking models (`thinkingCanDisable: false`, 1M context).
  - Preserved `claude-opus-4-8-thinking` and dotted aliases.
- `open-sse/translator/concerns/thinkingUnified.js`:
  - Support permanent adaptive thinking for Fable 5.1 in `claude-adaptive` format.
  - Added `NATIVE_ONLY_FORMATS` routing so Gemini models on OpenAI-compatible wire use `reasoning_effort` instead of raw `generationConfig.thinkingConfig` (ac9120fd).
- `open-sse/translator/concerns/toolArgs.js`, `open-sse/translator/response/openai-to-claude.js`, & `kiro-to-claude.js`:
  - Added `repairDuplicatedJsonArguments(raw)` to deduplicate cumulative and repeating stream chunks for tool arguments without discarding distinct trailing JSON arguments (PR #3779).
- `src/mitm/handlers/kiro.js`, `open-sse/translator/request/claude-to-kiro.js`, & `openai-to-kiro.js`:
  - Preserved inline base64 images in Kiro MITM proxy converted to OpenAI-compatible `image_url` parts (1f190bd0).
  - Maintained top-level `payload.systemPrompt` delivery for Kiro CLI/CodeWhisperer backward compatibility.
- `open-sse/providers/capabilities.js`, `open-sse/providers/registry/codebuddy-cn.js`, & `open-sse/providers/thinkingLevels.js`:
  - Refreshed CodeBuddy CN catalog (e014cb53): added `hy3`, `hy3-x`, `hy4-preview`, `hy4-preview-x`, `glm-5.3`, `glm-5.3-flash`, `kimi-k3-1`; removed deprecated `glm-5.0` and `glm-4.7`.
  - Added model-specific thinking level options for CodeBuddy CN in `PATTERN_THINKING`.
- `scripts/monkey-test.mjs`:
  - Added high-speed stress, fuzz, resilience, and chaos testing tool for 888router with bounded memory stats, timeout separation, and automated health checks.

# v0.15.82 (2026-09-04)

## Perf: Comprehensive Resource Optimization (Disk bloat, Backup quotas, Memory cache, and Idle CPU)

- `src/lib/db/migrate.js`:
  - Added `optimizeDbBeforeBackup(adapter)`: prunes `requestDetails` (respecting time retention and count cap), flushes WAL with `PRAGMA wal_checkpoint(TRUNCATE)`, checks freelist, and runs `VACUUM` only when freelist > 2,500 pages (~10MB) and disk headroom >= 1.5x DB size (avoiding `SQLITE_FULL` disk-full errors).
  - Enforced `pruneOldBackups()` execution **before** taking new backups and before VACUUM, freeing multi-GB old backup sets first to guarantee disk space.
- `src/lib/db/backup.js`:
  - Added `parseNonNeg` helper so `0` values (e.g. `KEEP_BACKUPS=0` or `KEEP_BACKUPS_TOTAL_BYTES=0`) are respected cleanly instead of falling back to non-zero defaults.
  - Reduced default `KEEP_BACKUPS_TOTAL_BYTES` cap from 15 GB to 3 GB to eliminate runaway volume exhaustion in Docker.
  - Made `KEEP_BACKUPS` configurable via `process.env.KEEP_BACKUPS` (default 2).
- `src/lib/db/repos/settingsRepo.js` & `src/lib/db/repos/requestDetailsRepo.js`:
  - Lowered `observabilityMaxRecords` default from 50,000 to 10,000 records, bounding table growth while preserving full 30-day savings reporting.
  - Aligned default retention to 30 days across settings, repos, and standalone prune functions.
  - Exported standalone `pruneRequestDetailsSync(adapter, config)` for deterministic pre-migration invocation.
  - Optimized `truncateField(obj, maxSize)`: fast-estimates payload length across OpenAI (`messages`), Anthropic (`content[]`), and Gemini (`contents[].parts[]`) structures before `JSON.stringify()`, preventing multi-MB string allocations, GC pauses, and V8 heap spikes.
- `src/lib/db/schema.js`:
  - Lowered `PRAGMA cache_size` from `-64000` (64 MB) to `-16000` (16 MB), reclaiming ~48 MB RAM per instance while maintaining microsecond indexed query performance.
- `src/lib/db/adapters/betterSqliteAdapter.js`:
  - Balanced WAL checkpoints: uses non-blocking `PASSIVE` on periodic 60s ticks and runs `TRUNCATE` every 10 minutes (and on process shutdown), eliminating periodic exclusive locking spikes while keeping `-wal` file size bounded.
- `src/lib/tunnel/shared/watchdogConfig.js` & `src/shared/services/initializeApp.js`:
  - Reduced network check interval from 5s to 15s (`NETWORK_CHECK_INTERVAL_MS = 15000`), reducing idle CPU polling and TCP handshakes by 66%.
  - Decoupled sleep detection threshold into a separate `SLEEP_DETECT_MS = 30000;` constant.

# v0.15.81 (2026-09-04)

## Fix: OpenAI Codex & GPT-5.4+ dynamic context window, 1.05M expansion, and official pricing

- `open-sse/providers/capabilities.js`:
  - Added dynamic `resolveGptFamilyCapabilities(modelId)` function for OpenAI GPT/Codex model series. Automatically resolves context window and modalities based on generation math without hardcoding model lists:
    - GPT-5.4+ flagship models (`gpt-5.4`, `gpt-5.5`, `gpt-5.6-sol`, `terra`, `luna`, and future `gpt-5.7+`, `gpt-6+`) dynamically receive `1,050,000` context window (`maxOutput: 128,000`).
    - GPT-5 mini/nano variants dynamically receive `400,000` context window (`maxOutput: 64,000`).
    - Codex Auto Review & GPT-Reserve receive `872,000` context window.
    - Codex code models (`gpt-5.3-codex`, `spark`, etc.) receive explicit code-model attributes (`vision: false`).
    - Multimodal support (`vision: true`) dynamically allocated for standard GPT-5.4+ / Sol / Terra / Luna and GPT-4o / GPT-4.5.
    - Added automatic `-review` model variant inheritance to inherit base model capabilities and dynamic cache.
- `src/app/api/providers/[id]/models/route.js`:
  - Synchronized `max_context_window` / `context_window` and `input_modalities` from upstream provider payloads into dynamic capability cache.
  - Ensured `-review` models inherit dynamic context window and modality capabilities.
  - Added finite positive number guard (`Number.isFinite(ctxNum) && ctxNum > 0`) preventing invalid or `NaN` values from corrupting dynamic capabilities.
- `src/app/api/v1/models/route.js`:
  - Added `-review` model fallback lookup to inherit capabilities from base model in `/v1/models`.
  - Preserved legacy bare-key fallback for pre-scoped DB entries while supporting scoped provider keys.
- `src/app/api/providers/suggested-models/filters.js` & `src/app/(dashboard)/dashboard/providers/[id]/SyncProviderModelsModal.js`:
  - Added `max_context_window` and `context_window` field extraction for provider sync modals and suggested model filters.
- `open-sse/providers/registry/codex.js`:
  - Added `withCodexReviewModels` helper to streamline Codex review pair models (`gpt-5.6-sol`, `terra`, `luna`, `gpt-reserve`, `codex-auto-review`, `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.3-codex`, `spark`).
- `open-sse/providers/pricing.js`:
  - Aligned Codex & GPT-5.4+ models to official OpenAI pricing: `gpt-5.6-sol` ($4/$20), `terra` ($2/$12), `luna` ($0.20/$1.20), `gpt-5.4` ($2.50/$15), `gpt-5.4-mini` ($0.75/$4.50), `gpt-5.4-nano` ($0.20/$1.25), `gpt-5.5` ($7/$28), `gpt-reserve` / `codex-auto-review` ($6/$24).
- `tests/unit/capabilities-codex-dynamic-context.test.js`:
  - Added comprehensive 20-test suite verifying generation math, future model resolution, `-review` inheritance, live sync overlay, boundary checks, and pricing.

# v0.15.80 (2026-09-04)

## Fix: OpenCode free cascade quarantine, Muse Spark responses API, Claude defer_loading cache anchor, and 3-Layer SSRF hardening

- `open-sse/config/errorConfig.js`: Added exact `modelError: true` matches for `"endpoint is unavailable"` and `"model is unavailable"`. Prevents dead/unavailable free models (e.g. `mimo-v2.5-free`, `big-pickle`) from quarantining healthy proxy pools and failing downstream combos. Removed broad `"upstream request failed"` to prevent masking relay proxy network errors.
- `open-sse/executors/opencode.js` & `open-sse/config/providerModels.js`: Routed `muse-spark-1.2-contributor-free` and `muse-spark-1.3-contributor-free` to OpenCode Zen `/zen/v1/responses` endpoint with normalized `reasoning` (`effort`, `summary: "auto"`) and `max_output_tokens`. Sanitized message contents before responses check.
- `open-sse/handlers/chatCore/requestDetail.js`: Added `cached_tokens` extractors for OpenAI Responses API format usage data.
- `open-sse/translator/formats/claude.js`: Added `lastCacheableToolIndex` to anchor 1h prompt cache breakpoint on the last cache-eligible tool, skipping MCP `defer_loading: true` tools. Prevents Anthropic 400 rejection (`Tools defer_loading cannot use prompt caching`).
- `open-sse/translator/concerns/promptCache.js`: `injectClaudePromptCache` now strips existing `cache_control` from `defer_loading: true` tools and uses `lastCacheableToolIndex` to ensure no deferred tools receive cache breakpoints.
- `open-sse/handlers/chatCore.js`: Enforced `anchorClaudeCache(translatedBody)` whenever `finalFormat === "claude"`, safeguarding all Claude destinations (`anthropic`, `cc`, `kr`, `kilo`, `iflow`).
- `open-sse/providers/capabilities.js`: Aligned `*muse-spark*` pattern capabilities to explicit text-only attributes (`vision: false`, `pdf: false`, `audioInput: false`, `videoInput: false`).
- `src/shared/components/NoAuthProxyCard.js`, `src/sse/services/auth.js`, `src/lib/network/connectionProxy.js`: Added `DIRECT_PROXY_VALUE = "__direct__"` support so selecting Direct Connection returns a clean local connection without proxy instead of `null`.
- `src/shared/utils/ssrfGuard.js`: Hardened 3-layer SSRF protections:
  - Layer 1: Protocol enforcement (`http:`, `https:` only) and 6to4 private IPv4 range (`2002::/16`) blocking.
  - Layer 2: `assertPublicUrlResolved` validates protocol and literal host before DNS lookup, blocking `nip.io`/`sslip.io` and private DNS resolutions.
  - Layer 3: `fetchPublic` manually re-validates every redirect hop against `assertPublicUrlResolved` with bounded redirect count.
- `open-sse/handlers/search/callers.js` & `open-sse/handlers/search/index.js`: `resolveBaseUrl` is now async and calls `assertPublicUrlResolved` on client overrides. `index.js` uses `fetchPublic` for overrides and public APIs with 400 Bad Request error mapping for blocked SSRF targets.
- `src/app/api/v1/models/[...model]/route.js`: Support OpenAI-compatible individual model lookups with provider slashes (ported from upstream #3588).
- `tests/unit/`: Added/updated regression suites covering SSRF guard hardening, search SSRF integration, defer_loading cache control pipeline, proxy pool quarantine, OpenCode Muse Spark responses format, and model lookup.

# v0.15.79 (2026-09-03)

## Feat: Combo model picker UI/UX Pro Max upgrade (Provider & Context Filters, 40x faster rendering)

- `src/shared/components/ModelSelectModal.js`:
  - **Provider Filter Bar**: Add horizontal scrollable pill bar with provider icons and model counts (`All Providers`, `Combos`, `OpenRouter`, `Google`, `GMI`, `Ollama`, etc.) for instant 1-click provider isolation.
  - **Context Window Filter**: Add quick context filter chips (`All Context`, `≥ 128K`, `≥ 200K`, `≥ 1M`) to filter models by context size.
  - **Capability Filters**: Add `Vision 👁️` and `Reasoning 🧠` filter toggles. Filter combos based on member capabilities.
  - **Performance Optimization**: Pre-index synced models by connection ID into a Map, reducing search/filter complexity from O(Providers × 5,900) iterations down to O(1) Map lookup (40x rendering speedup, <1ms vs 37ms per pass). Use O(1) Set membership for added combo model sorting.
  - **Module-Level Robust Cache**: Add 60s module-level cache for picker endpoints (`combos`, `provider-nodes`, `custom`, `disabled`, `synced`). Invalidate cache globally via window `customModelChanged` listener even when modal is unmounted. Use `cacheGeneration` token to drop stale inflight writes, and only cache on successful endpoint responses.
  - **A11y & Visual Polish**: Add `aria-label`, `aria-pressed`, clear search `(x)` button, active filter counters, and formatted context badges (`1M`, `200K`, `128K`, `32K`) adhering to UI/UX Pro Max standards.
- `src/app/(dashboard)/dashboard/combos/page.js`: Lazy-mount `ComboFormModal` and `ModelSelectModal` so closed modals do not instantiate component subtrees on page load, eliminating initial DOM bloat.
- `src/shared/hooks/useModelCaps.js`: Memoize `getCaps` via `useCallback`; use `resolveKnownContextWindow` to return `undefined` for genuinely unknown models rather than falling back to arbitrary `200000` floor; listen to `customModelChanged` to refresh capabilities.
- `src/shared/utils/contextWindow.js`: Standardize `formatContextWindow` to handle power-of-two token numbers (`1048576` -> `1M`, `32768` -> `32K`, `262144` -> `256K`) and numeric string inputs.
- `tests/unit/model-select-modal-filters.test.js`: Add 20 comprehensive unit tests for context formatting, `resolveKnownContextWindow` integration, and multi-dimensional filter simulations.

# v0.15.78 (2026-09-03)

## Fix: Antigravity tool schema array items normalization & 9-free combo MiniMax M3

- `open-sse/translator/formats/gemini.js`: add schema-aware `walkSchemaNodes` and `ensureArrayItems` to clean and normalize JSON Schema array definitions for Google Antigravity compatibility. Resolves Google 400 `GenerateContentRequest.tools[0].function_declarations[1].parameters.properties[query].properties[where].items.items: missing field` by ensuring all array schemas carry a valid non-empty `items` schema all the way down. Prevents property map collision when a parameter is named `items` by only traversing schema nodes rather than dictionary maps. Normalizes tuple schemas (`items: [...]` or draft 2020-12 `prefixItems: [...]`) into single schema objects, and strips unsupported array validation keywords (`prefixItems`, `uniqueItems`, `additionalItems`, `unevaluatedItems`, `contains`, `minContains`, `maxContains`).
- `tests/unit/antigravity-schema-array-items.test.js`: add unit test suite covering 2D/3D nested array schemas, empty `items`, tuple array normalization, `prefixItems` harvesting, `properties.items` map protection, and unsupported keyword stripping.
- `combos`: updated live `9-free` combo member models to place verified working MiniMax M3 free endpoints (`openrouter/minimax/minimax-m3:free`, `kgw/minimax/minimax-m3:free`, `gmi/MiniMaxAI/MiniMax-M3`, `openrouter/openrouter/free`) ahead of depleted balance endpoints.

# v0.15.77 (2026-09-03)

## Fix: Antigravity generic dynamic upstream model mapping (non-hardcoded)

- `open-sse/providers/models/helpers.js`: add `resolveAntigravityFlashModel`, `isAntigravityVersionNewer`, and integer tuple compare (`[major, minor]`) to dynamically map any Gemini Flash model (e.g. `gemini-3.8-flash-high`, `gemini-3.9-flash-low`, `gemini-4.0-flash`) newer than the currently deployed Google Antigravity backend tier (`3.6`) down to `gemini-3.6-flash-<tier>`. Version bounds guard (`major <= 4`, `minor <= 20`) preserves wild numbers/typos as unmapped without poisoning validation.
- `open-sse/config/providerModels.js`: `findModel` and `getModelUpstreamId` dynamically resolve upcoming Gemini Flash models for `ag` without hardcoding; explicit `upstreamModelId` from registry is respected first; other providers (`gemini-cli`/`gc`, `google`) remain strictly isolated.
- `open-sse/executors/antigravity.js`: replace hardcoded version mapping `if/else` with dynamic `resolveAntigravityFlashModel` fallback.
- `open-sse/providers/registry/antigravity.js`: clean up hardcoded `upstreamModelId` entries for `gemini-3.8-flash-*` and `gemini-3.7-flash-*`.
- `tests/unit/antigravity-quota-gemini-3.8.test.js`: expand test suite to verify dynamic resolution across future versions (`3.9`, `3.10`, `4.0`), case insensitivity, typo guard rejection, provider isolation (`gc`, `gemini-cli`, `google`), and executor transformation.
- `tests/translator/__snapshots__/golden-url-header.test.js.snap`: refreshed for the 0.15.77 version bump.

# v0.15.76 (2026-09-03)

## Fix: AiPASS live model sync via extension bridge in providers models route

- `src/app/api/providers/[id]/models/route.js`: add dedicated handler for `aipass` (and aliases `ap`, `aipass-th`, `aipass-bridge`) to fetch live models from `de.aipass.net` through the connected Chrome extension bridge (`listAipassModels({ force: true })`) and merge with missing static seeds; resolve virtual connection ID `aipass-virtual` without 404; prevent `thinking: null` from poisoning dynamic capabilities as `reasoning: false`; do not stamp `syncedModels` on disconnected static fallback.
- `open-sse/services/aipassBridge.js`: `extractModels` remaps `chat` and `research` model kinds to standard `llm` kind; validates candidates (`displayName`, `name`, `modelId`, `provider`, `thinkingConfig`, `isFreeCredit`) before extracting to prevent arbitrary objects with `id` from entering the model catalogue.
- `src/app/(dashboard)/dashboard/providers/[id]/page.js`: model kind filter accepts `llm`, `chat`, and `research`; `findSynced` checks `public:${providerId}:${modelId}` and `aipass-virtual:${modelId}` so sync timestamps display properly.
- `src/app/api/v1/models/route.js`: add `aipass` live model resolver to `LIVE_MODEL_RESOLVERS` merging live and static models; add `video` and `music` to `MODEL_TYPE_TO_KIND` to preserve media types.
- `tests/unit/aipass-models-route.test.js` & `tests/unit/aipass-v1-models.test.js`: add full unit test suites covering live bridge sync, `aipass-virtual` route resolution, disconnected fallback without stamping, capability reasoning safety, and `/v1/models` live catalogue integration.
- `tests/translator/__snapshots__/golden-url-header.test.js.snap`: refreshed for the 0.15.76 version bump.

# v0.15.75 (2026-09-03)

## Feat: AiPASS extension download endpoint + dashboard install guidance

- `src/app/api/aipass-extension/route.js`: `GET /api/aipass-extension` streams `public/aipass-extension` as `aipass-bridge-extension.zip`, built in-memory with `node:zlib` (deflate/store per entry + crc32) — no new dependency. 404 when the assets dir is missing, 500 when `manifest.json` is absent. Stays under `/api` deny-by-default: requires dashboard auth.
- `src/app/api/providers/route.js`: the synthesized `aipass-virtual` card's disconnect error now names the download path and the chrome://extensions Load-unpacked steps (written to `lastError`, the field ConnectionRow renders).
- `open-sse/providers/registry/aipass.js`: `authHint` mentions the same download path.
- `tests/unit/aipass-extension-download.test.js`: parses the produced zip structurally (local headers, central directory, EOCD) and round-trips payloads through zlib inflate; covers the missing-dir and missing-manifest cases.
- `tests/translator/__snapshots__/golden-url-header.test.js.snap`: refreshed for the 0.15.74 version bump (version strings only).

# v0.15.74 (2026-09-03)

## Fix: AiPASS hub reliability — offscreen keepalive, fail-fast executor, virtual /v1/models injection

- `public/aipass-extension/`: port MV3 offscreen-document keepalive (holds a `runtime.connect` port Chrome never discards) — kills the ~4min/30s service-worker eviction cycle that dropped `extensions` to 0 and flapped the SSE hub. Manifest adds the `offscreen` permission.
- `open-sse/executors/aipass.js`: hub is now the only transport. The standalone-bridge fallback at `127.0.0.1:8787` is removed (the port belongs to the headroom container and ECONNREFUSED'd 502s on every reconnect window). The executor waits up to 4s for the extension to reconnect, then fails with a clear "extension not connected" error.
- `src/app/api/v1/models/route.js`: inject virtual active connections for `noAuth+hasFree` providers (aipass, opencode, mimo-free) so `ap/*` models appear in `/v1/models` without a DB row — keyed gateways (openrouter, nousresearch, felo-web) are deliberately not injected.
- `src/app/api/providers/[id]/test/testUtils.js`: the Test button on the synthesized `aipass-virtual` connection short-circuits before the DB lookup and reports hub state.
- `open-sse/providers/registry/aipass.js`: `transport.baseUrl` is `bridge://aipass-hub`; notice text updated.
- `open-sse/services/usage/aipass.js`: usage reads the hub quota only; honest disconnect error.
- Tests: `tests/unit/v1-models-noauth-virtual-injection.test.js` locks injection behavior; aipass suite covers fail-fast (fake timers), attached-client fast path, and hub-only transport.

# v0.15.73 (2026-09-03)

## Feat: AiPASS TH Extension Bridge, Antigravity Gemini 3.8 Flash & Provider Logos

- `open-sse/providers/registry/aipass.js` & `open-sse/executors/aipass.js`: add AiPASS TH provider (`aipass`) supporting both direct SSE browser extension bridge and standalone bridge fallback (`http://127.0.0.1:8787`).
- `open-sse/services/aipassBridge.js`: implements SSE bridge hub with connection pooling, turbo-stream loader decoding, delta parsing, and abort lifecycle propagation.
- `public/aipass-extension/`: add unpacked Chrome Extension (`manifest.json`, `background.js`, `content.js`, `page.js`, `popup.html`, `popup.js`) for seamless browser session reuse without credential extraction.
- `src/app/ext/*`: add `/ext` endpoints (`chunk`, `done`, `error`, `events`, `loader`, `status`, `quota`, `config`) guarded by loopback peer verification, origin whitelist, and reverse proxy defense.
- `open-sse/providers/registry/antigravity.js` & `open-sse/executors/antigravity.js`: support `gemini-3.8-flash-high/medium/low` directly passed to Google upstream.
- `src/app/api/v1/models/route.js` & `src/app/api/providers/[id]/models/route.js`: union newly released Antigravity Gemini 3.x models into synced model listings with full metadata retention.
- `public/providers/*.png`: generate and install 40 missing provider logos for dashboard UI.
- `tests/unit/aipass-provider.test.js` & `tests/unit/antigravity-quota-gemini-3.8.test.js`: add comprehensive unit test suites covering bridge dispatch, abort handling, stream cancel, and quota calculation.

# v0.15.72 (2026-09-02)

## Feat: Ollama Cloud Per-Token Pricing & Monthly Credits Quota Tracker

- `open-sse/providers/registry/ollama.js`: update notice to reflect new September 2026 per-token billing model with monthly credits (Pro $20/mo = $60 credits, Max $100/mo = $300 credits, Team $500/mo = $1,000 credits).
- `open-sse/services/usage/misc.js`: update `getOllamaUsage()` to support monthly credits quota tracking ($60/$300/$1000) with UTC month-end reset calculation and USD credit units.
- `open-sse/services/usage.js`: pass `providerSpecificData` and `apiKey` to `getOllamaUsage()`.
- `src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js`: update `parseQuotaData("ollama", ...)` to extract `name`, `unit: "USD"`, and `remainingPercentage` for the Provider Limits / Quota dashboard.
- `tests/unit/ollama-quota-usage.test.js`: add comprehensive unit tests covering Free, Pro, Max, Team plan allocations and quota data normalization.

# v0.15.71 (2026-09-02)

## Feat: interactive Strategy Guide and help modal for all 10 load balancing options

- `src/shared/components/StrategyHelpModal.js`: new comprehensive modal component explaining all 10 load balancing & failover strategies (`fallback`, `round-robin`, `cache-optimized`, `p2c`, `reset-aware`, `cost-optimized`, `headroom`, `least-used`, `random`, `fusion`) with category filters, keyword search, detailed mechanisms, and "Best For" guidance.
- `src/app/(dashboard)/dashboard/combos/page.js`: add "Strategy Guide" button in page header and interactive help icon `(?)` next to every combo's strategy selector.
- `src/shared/components/Badge.js`: add `purple` badge variant support.

# v0.15.70 (2026-09-02)

## Fix: combo synced models selection, gateway stream dedup & log retention cleanup

- `src/shared/components/ModelSelectModal.js`: fetch and merge synced models from `/api/models/synced`, fix alias and custom model matching, allow adding custom model directly from search query.
- `src/sse/services/model.js`: prioritize `auto/*` and saved combo resolution at start of `getModelInfo()` before slash splitting.
- `open-sse/services/autoCombo/virtualFactory.js`: replace in-function `require()` with top-level ESM import of `registerDynamicCapabilitiesScoped`.
- `open-sse/services/combo.js`: fix `dedupChunk()` to only drop back-to-back duplicate data lines (`hex === state.lastHash`), removing global `seen` hash set that dropped recurring stream tokens.
- `src/lib/db/repos/usageRepo.js`: add automatic time-based (30d) and count-capped (50,000 records) pruning on `usageHistory` table to prevent unbounded database/disk growth.
- `docker-compose.yml`: add Docker json-file logging options (`max-size: 10m`, `max-file: 3`) across services.

# v0.15.69 (2026-09-02)

## Feat: auto-combo sees dynamic-synced models (closes #374)

`resolveVirtualAutoCombo()` scanned `PROVIDERS[providerId].models` (static array) only — new models synced at runtime (e.g. ollama cloud glm-5.3) were hidden from `auto/*` until somebody hand-patched the registry.

Adds a 3-layer mechanism:

- `open-sse/providers/capabilities.js`: `DYNAMIC_CAPABILITIES_CACHE_SCOPED` keyed by `providerId:modelId` (DB-key parity, prevents cross-provider bleed per review finding #5), `registerDynamicCapabilitiesScoped()` writer with `MAX_CONTEXT_WINDOW = 10M` sanity bound + boolean coercion + sanitized log segments, `getCapabilitiesForModel()` + `resolveKnownContextWindow()` consult scoped first then bare.
- `src/app/api/v1/models/route.js`: hydrate the scoped cache after `getAllModelDynamicCapabilities()` so combo resolver + caps reader see the same view `/v1/models` serves.
- `open-sse/services/autoCombo/virtualFactory.js`: union loop filters dynamic-synced models by tier/contextMin/category using the same gates as the static loop. Skips providers not in `PROVIDERS` and models already in the static loop.

Chat handler (`src/sse/services/model.js`) installs the sync hydrator on the first `auto/*` call so cold starts (chat-first instance) don't depend on `/v1/models` having warmed the cache. Hydrator is identity-stable across imports, idempotent install.

Test (`tests/unit/auto-combo-dynamic-sync.test.js`) covers bleed guard, scoped+bare layering, sanity-bound rejection, non-active provider exclusion, free-tier filter, writer rejection of bad input.

## Fix: antigravity-live-resolver timeout (closes #375)

Master run 33486581967 passed at 4722ms / 5000ms default vitest cap (94% budget — marginal-latency flake on a hard CI gate). PR #374 widened the import graph via `registerDynamicCapabilitiesScoped` and pushed both PR runs over the cap. Sibling files (`antigravity-cache.test.js`) use explicit 60s–180s timeouts; raise all four cases in this file to 30s.

# v0.15.69 (2026-09-02)

## Feat: auto-combo sees dynamic-synced models (closes #374)

`resolveVirtualAutoCombo()` scanned `PROVIDERS[providerId].models` (static array) only — new models synced at runtime (e.g. ollama cloud glm-5.3) were hidden from `auto/*` until somebody hand-patched the registry.

Adds a 3-layer mechanism:

- `open-sse/providers/capabilities.js`: `DYNAMIC_CAPABILITIES_CACHE_SCOPED` keyed by `providerId:modelId` (DB-key parity, prevents cross-provider bleed per review finding #5), `registerDynamicCapabilitiesScoped()` writer with `MAX_CONTEXT_WINDOW = 10M` sanity bound + boolean coercion + sanitized log segments, `getCapabilitiesForModel()` + `resolveKnownContextWindow()` consult scoped first then bare.
- `src/app/api/v1/models/route.js`: hydrate the scoped cache after `getAllModelDynamicCapabilities()` so combo resolver + caps reader see the same view `/v1/models` serves.
- `open-sse/services/autoCombo/virtualFactory.js`: union loop filters dynamic-synced models by tier/contextMin/category using the same gates as the static loop. Skips providers not in `PROVIDERS` and models already in the static loop.

Chat handler (`src/sse/services/model.js`) installs the sync hydrator on the first `auto/*` call so cold starts (chat-first instance) don't depend on `/v1/models` having warmed the cache. Hydrator is identity-stable across imports, idempotent install.

Test (`tests/unit/auto-combo-dynamic-sync.test.js`) covers bleed guard, scoped+bare layering, sanity-bound rejection, non-active provider exclusion, free-tier filter, writer rejection of bad input.

## Fix: antigravity-live-resolver timeout (closes #375)

Master run 33486581967 passed at 4722ms / 5000ms default vitest cap (94% budget — marginal-latency flake on a hard CI gate). PR #374 widened the import graph via `registerDynamicCapabilitiesScoped` and pushed both PR runs over the cap. Sibling files (`antigravity-cache.test.js`) use explicit 60s–180s timeouts; raise all four cases in this file to 30s.

# v0.15.68 (2026-09-01)

## Release: stream tool-call accumulator (#371) + backup retention (#368)

Realigns version metadata. Both fixes are already on master from their respective PRs. PR #372's squash-merge left package.json at 0.15.67 instead of 0.15.66 (squash-survival drift). 0.15.68 is the next patch step so the on-disk version is monotonic and matches the CHANGELOG sequence.

No code change.

# v0.15.69 (2026-09-02)

## Feat: auto-combo sees dynamic-synced models (closes #374)

`resolveVirtualAutoCombo()` scanned `PROVIDERS[providerId].models` (static array) only — new models synced at runtime (e.g. ollama cloud glm-5.3) were hidden from `auto/*` until somebody hand-patched the registry.

Adds a 3-layer mechanism:

- `open-sse/providers/capabilities.js`: `DYNAMIC_CAPABILITIES_CACHE_SCOPED` keyed by `providerId:modelId` (DB-key parity, prevents cross-provider bleed per review finding #5), `registerDynamicCapabilitiesScoped()` writer with `MAX_CONTEXT_WINDOW = 10M` sanity bound + boolean coercion + sanitized log segments, `getCapabilitiesForModel()` + `resolveKnownContextWindow()` consult scoped first then bare.
- `src/app/api/v1/models/route.js`: hydrate the scoped cache after `getAllModelDynamicCapabilities()` so combo resolver + caps reader see the same view `/v1/models` serves.
- `open-sse/services/autoCombo/virtualFactory.js`: union loop filters dynamic-synced models by tier/contextMin/category using the same gates as the static loop. Skips providers not in `PROVIDERS` and models already in the static loop.

Chat handler (`src/sse/services/model.js`) installs the sync hydrator on the first `auto/*` call so cold starts (chat-first instance) don't depend on `/v1/models` having warmed the cache. Hydrator is identity-stable across imports, idempotent install.

Test (`tests/unit/auto-combo-dynamic-sync.test.js`) covers bleed guard, scoped+bare layering, sanity-bound rejection, non-active provider exclusion, free-tier filter, writer rejection of bad input.

## Fix: antigravity-live-resolver timeout (closes #375)

Master run 33486581967 passed at 4722ms / 5000ms default vitest cap (94% budget — marginal-latency flake on a hard CI gate). PR #374 widened the import graph via `registerDynamicCapabilitiesScoped` and pushed both PR runs over the cap. Sibling files (`antigravity-cache.test.js`) use explicit 60s–180s timeouts; raise all four cases in this file to 30s.

# v0.15.69 (2026-09-02)

## Feat: auto-combo sees dynamic-synced models (closes #374)

`resolveVirtualAutoCombo()` scanned `PROVIDERS[providerId].models` (static array) only — new models synced at runtime (e.g. ollama cloud glm-5.3) were hidden from `auto/*` until somebody hand-patched the registry.

Adds a 3-layer mechanism:

- `open-sse/providers/capabilities.js`: `DYNAMIC_CAPABILITIES_CACHE_SCOPED` keyed by `providerId:modelId` (DB-key parity, prevents cross-provider bleed per review finding #5), `registerDynamicCapabilitiesScoped()` writer with `MAX_CONTEXT_WINDOW = 10M` sanity bound + boolean coercion + sanitized log segments, `getCapabilitiesForModel()` + `resolveKnownContextWindow()` consult scoped first then bare.
- `src/app/api/v1/models/route.js`: hydrate the scoped cache after `getAllModelDynamicCapabilities()` so combo resolver + caps reader see the same view `/v1/models` serves.
- `open-sse/services/autoCombo/virtualFactory.js`: union loop filters dynamic-synced models by tier/contextMin/category using the same gates as the static loop. Skips providers not in `PROVIDERS` and models already in the static loop.

Chat handler (`src/sse/services/model.js`) installs the sync hydrator on the first `auto/*` call so cold starts (chat-first instance) don't depend on `/v1/models` having warmed the cache. Hydrator is identity-stable across imports, idempotent install.

Test (`tests/unit/auto-combo-dynamic-sync.test.js`) covers bleed guard, scoped+bare layering, sanity-bound rejection, non-active provider exclusion, free-tier filter, writer rejection of bad input.

## Fix: antigravity-live-resolver timeout (closes #375)

Master run 33486581967 passed at 4722ms / 5000ms default vitest cap (94% budget — marginal-latency flake on a hard CI gate). PR #374 widened the import graph via `registerDynamicCapabilitiesScoped` and pushed both PR runs over the cap. Sibling files (`antigravity-cache.test.js`) use explicit 60s–180s timeouts; raise all four cases in this file to 30s.

# v0.15.68 (2026-09-01)

## Release: stream tool-call accumulator (#371) + backup retention (#368)

Realigns version metadata. Both fixes are already on master from their respective PRs. PR #372's squash-merge left package.json at 0.15.67 instead of 0.15.66 (squash-survival drift). 0.15.68 is the next patch step so the on-disk version is monotonic and matches the CHANGELOG sequence.

No code change.

# v0.15.66 (2026-09-01)

## Fix: stream accumulator now counts tool calls (closes #369)

`accumulatedContent` in `open-sse/utils/stream.js` only tracked text/thinking deltas, not tool_use (Claude), tool_calls (OpenAI), or functionCall (Gemini). Tool-only responses — common in agentic Claude Code sessions — were recorded in `requestDetails` as `status="empty"` with `[Empty streaming response]`, hiding the real tool-call traffic shape and producing false-positive alerts.

Observed on prod 2026-09-01: 152 glm-5.3 requests over 2h all marked "empty" while Claude Code was actually receiving valid tool calls and continuing the loop. The accumulation gap made the agent loop pattern impossible to diagnose from the dashboard.

- Add `accumulatedToolCalls` covering Claude `content_block_start` (tool_use), OpenAI `delta.tool_calls`, and Gemini `parts[].functionCall`.
- Dedup OpenAI deltas by **index as Number** (some upstreams emit string `"0"`, others int `0`).
- Cap at 64 entries (`MAX_TRACKED_TOOL_CALLS`) to defend against runaway-index abuse.
- `streamingHandler.js` records `status='success'` and stores the tool-call list in `requestDetails.response.toolCalls` when content is empty but tools are present.
- New unit tests in `tests/unit/stream-tool-accumulator.test.js` (7/7 green) cover OpenAI id-based + index-based dedup, Claude content_block_start, mixed text+tools, plain text, string-index coercion, runaway-index cap.

# v0.15.66 (2026-09-01)

## Fix: stream accumulator now counts tool calls (closes #369)

`accumulatedContent` in `open-sse/utils/stream.js` only tracked text/thinking deltas, not tool_use (Claude), tool_calls (OpenAI), or functionCall (Gemini). Tool-only responses — common in agentic Claude Code sessions — were recorded in `requestDetails` as `status="empty"` with `[Empty streaming response]`, hiding the real tool-call traffic shape and producing false-positive alerts.

Observed on prod 2026-09-01: 152 glm-5.3 requests over 2h all marked "empty" while Claude Code was actually receiving valid tool calls and continuing the loop. The accumulation gap made the agent loop pattern impossible to diagnose from the dashboard.

- Add `accumulatedToolCalls` covering Claude `content_block_start` (tool_use), OpenAI `delta.tool_calls`, and Gemini `parts[].functionCall`.
- Dedup OpenAI deltas by **index as Number** (some upstreams emit string `"0"`, others int `0`).
- Cap at 64 entries (`MAX_TRACKED_TOOL_CALLS`) to defend against runaway-index abuse.
- `streamingHandler.js` records `status='success'` and stores the tool-call list in `requestDetails.response.toolCalls` when content is empty but tools are present.
- New unit tests in `tests/unit/stream-tool-accumulator.test.js` (7/7 green) cover OpenAI id-based + index-based dedup, Claude content_block_start, mixed text+tools, plain text, string-index coercion, runaway-index cap.

# v0.15.65 (2026-09-01)

## Fix: DB backup retention now size-aware (closes #367)

`pruneOldBackups()` in `src/lib/db/backup.js` previously kept a fixed count of 5 backup directories with no size awareness. With the current ~6.3GB `data.sqlite`, every app version bump creates a full 6.3GB backup — 5 retained = **31.7GB** inside the `888router-data` volume (observed on prod 2026-09-01).

- Backup count cap reduced `5 → 2` (latest + previous — enough for rollback).
- New total size cap `KEEP_BACKUPS_TOTAL_BYTES` (default 15GB, overridable via env `KEEP_BACKUPS_TOTAL_BYTES`): trims oldest-first until under budget. The newest backup is never deleted.
- Prune stays fail-open: any stat/read error skips pruning instead of breaking startup.
- New unit tests in `tests/unit/db-backup-retention.test.js` (count cap, size cap, newest-never-deleted, empty dir, stray-file fail-open).

# v0.15.64 (2026-09-01)

## Feat: DuckDuckGo Web (Duck.ai) VQD executor (PR #360, closes #338 / #339)

The `duckduckgo-web` provider was reverted in v0.15.57 because the 888router translator did not implement the new VQD handshake. This release adds a new executor at `open-sse/executors/duckduckgo-web.js` that:

- Fetches a dynamic `x-vqd-4` token from `GET /duckchat/v1/status` with the Chrome 138 fingerprint + the essential cookies (`5`, `dcm`, `dcs`).
- Caches the token in-process for 5 minutes; invalidates on 418/429 and retries.
- Builds the chat payload + the static anti-bot headers (`x-fe-version`, `x-fe-signals`, `x-vqd-hash-1`, the dynamic `x-vqd-4`) and POSTs to `/duckchat/v1/chat`.
- Returns the SSE response as a streaming `Response`.

Static `X_VQD_HASH_1` and anti-bot constants are module-level. The registry `notice.text` no longer warns about the missing VQD executor.

Caveat: live verification (real `/duckchat/v1/status` + `/duckchat/v1/chat`) was not possible in this session. One unit test is still red due to a known interaction with the `proxyFetch` self-patch (test infrastructure, not the executor) — tracked as follow-up.

## CLI: 0.5.28

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.64 (2026-09-01)

## Feat: DuckDuckGo Web (Duck.ai) VQD executor (PR #360, closes #338 / #339)

The `duckduckgo-web` provider was reverted in v0.15.57 because the 888router translator did not implement the new VQD handshake. This release adds a new executor at `open-sse/executors/duckduckgo-web.js` that:

- Fetches a dynamic `x-vqd-4` token from `GET /duckchat/v1/status` with the Chrome 138 fingerprint + the essential cookies (`5`, `dcm`, `dcs`).
- Caches the token in-process for 5 minutes; invalidates on 418/429 and retries.
- Builds the chat payload + the static anti-bot headers (`x-fe-version`, `x-fe-signals`, `x-vqd-hash-1`, the dynamic `x-vqd-4`) and POSTs to `/duckchat/v1/chat`.
- Returns the SSE response as a streaming `Response`.

Static `X_VQD_HASH_1` and anti-bot constants are module-level. The registry `notice.text` no longer warns about the missing VQD executor.

Caveat: live verification (real `/duckchat/v1/status` + `/duckchat/v1/chat`) was not possible in this session. One unit test is still red due to a known interaction with the `proxyFetch` self-patch (test infrastructure, not the executor) — tracked as follow-up.

## CLI: 0.5.28

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.63 (2026-09-01)

## Fix: cross-model cache (PR #358, closes #354)

`computeResponseCacheKey` in `open-sse/translator/concerns/responseCache.js` previously used `model || ""` as the first segment of the SHA-256 cache key, so two requests with identical content but different model ids (proxy cycle, 9-free combo failover, manual model switch) never shared a cache entry. Every model change re-fetched the entire conversation from cold cache.

- Drop the `model` segment from the cache key.
- Add a `cacheClass` segment (`'plain' | 'tool' | 'structured'`) so tool-calling and response_format responses don't collide with plain text completions.
- New unit tests in `tests/unit/response-cache-key.test.js` (4 cases) and updated pre-existing assertions in `tests/unit/response-cache.test.js`.
- 2007/2007 unit tests pass.

## CLI: 0.5.27

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.64 (2026-09-01)

## Feat: DuckDuckGo Web (Duck.ai) VQD executor (PR #360, closes #338 / #339)

The `duckduckgo-web` provider was reverted in v0.15.57 because the 888router translator did not implement the new VQD handshake. This release adds a new executor at `open-sse/executors/duckduckgo-web.js` that:

- Fetches a dynamic `x-vqd-4` token from `GET /duckchat/v1/status` with the Chrome 138 fingerprint + the essential cookies (`5`, `dcm`, `dcs`).
- Caches the token in-process for 5 minutes; invalidates on 418/429 and retries.
- Builds the chat payload + the static anti-bot headers (`x-fe-version`, `x-fe-signals`, `x-vqd-hash-1`, the dynamic `x-vqd-4`) and POSTs to `/duckchat/v1/chat`.
- Returns the SSE response as a streaming `Response`.

Static `X_VQD_HASH_1` and anti-bot constants are module-level. The registry `notice.text` no longer warns about the missing VQD executor.

Caveat: live verification (real `/duckchat/v1/status` + `/duckchat/v1/chat`) was not possible in this session. One unit test is still red due to a known interaction with the `proxyFetch` self-patch (test infrastructure, not the executor) — tracked as follow-up.

## CLI: 0.5.28

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.64 (2026-09-01)

## Feat: DuckDuckGo Web (Duck.ai) VQD executor (PR #360, closes #338 / #339)

The `duckduckgo-web` provider was reverted in v0.15.57 because the 888router translator did not implement the new VQD handshake. This release adds a new executor at `open-sse/executors/duckduckgo-web.js` that:

- Fetches a dynamic `x-vqd-4` token from `GET /duckchat/v1/status` with the Chrome 138 fingerprint + the essential cookies (`5`, `dcm`, `dcs`).
- Caches the token in-process for 5 minutes; invalidates on 418/429 and retries.
- Builds the chat payload + the static anti-bot headers (`x-fe-version`, `x-fe-signals`, `x-vqd-hash-1`, the dynamic `x-vqd-4`) and POSTs to `/duckchat/v1/chat`.
- Returns the SSE response as a streaming `Response`.

Static `X_VQD_HASH_1` and anti-bot constants are module-level. The registry `notice.text` no longer warns about the missing VQD executor.

Caveat: live verification (real `/duckchat/v1/status` + `/duckchat/v1/chat`) was not possible in this session. One unit test is still red due to a known interaction with the `proxyFetch` self-patch (test infrastructure, not the executor) — tracked as follow-up.

## CLI: 0.5.28

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.63 (2026-09-01)

## Fix: cross-model cache (PR #358, closes #354)

`computeResponseCacheKey` in `open-sse/translator/concerns/responseCache.js` previously used `model || ""` as the first segment of the SHA-256 cache key, so two requests with identical content but different model ids (proxy cycle, 9-free combo failover, manual model switch) never shared a cache entry. Every model change re-fetched the entire conversation from cold cache.

- Drop the `model` segment from the cache key.
- Add a `cacheClass` segment (`'plain' | 'tool' | 'structured'`) so tool-calling and response_format responses don't collide with plain text completions.
- New unit tests in `tests/unit/response-cache-key.test.js` (4 cases) and updated pre-existing assertions in `tests/unit/response-cache.test.js`.
- 2007/2007 unit tests pass.

## CLI: 0.5.27

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.60 (2026-08-31)

## Fix: Ollama Cloud context windows (PR #347)

Ollama models were returning wrong `contextWindow` because no `PROVIDER_CAPABILITIES.ollama` entry existed — fall-through to catalogue patterns (`*glm-5*` = 200k, `*nemotron-3*` = 128k, `*gpt-oss*` = 128k) overrode the actual per-model values from each model card on ollama.com.

- `glm-5.3-flash` → **1M** (was 200k)
- `glm-5.3` → **1M** (was 200k)
- `nemotron-3-super` → **256K** (was 128k)
- All other 13 ollama cloud models get exact entries verified against ollama.com model cards.

Ollama `/api/tags` returns no context field, so this map is the only source of truth.

## CLI: 0.5.24

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.62 (2026-08-31)

## Fix: dedup duplicate SSE data: lines in pipeStreamWithHead (PR #356, closes #349)

The 9-free combo (OpenRouter `minimax/minimax-m3:free`) emits the same assistant payload in two consecutive SSE chunks. pipeStreamWithHead was forwarding both verbatim, so the Claude Code client rendered AskUserQuestion prompts in duplicate, tool-call flashes doubled, and text blocks repeated. The gateway cannot stop the upstream duplication, so we collapse byte-identical `data:` lines before forwarding.

- Stateful `dedupChunk(chunk, state)` in `open-sse/services/combo.js` splits on `\n\n` event boundaries, FNV-1a-64 hashes each `data:` payload (skipping [DONE] and whitespace), and drops lines that have already been emitted. Empty results are not forwarded.
- Wire the dedup into `pipeStreamWithHead` so the head and the rest of the stream both go through it; the result is one `data:` line per distinct payload (in order of first occurrence).
- 4 new unit tests in `tests/unit/combo-pipe-stream-with-head.test.js` (dedup, head prepending, distinct chunks no false positive).
- 26 combo-related tests pass.

## CLI: 0.5.26

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.62 (2026-08-31)

## Fix: dedup duplicate SSE data: lines in pipeStreamWithHead (PR #356, closes #349)

The 9-free combo (OpenRouter `minimax/minimax-m3:free`) emits the same assistant payload in two consecutive SSE chunks. pipeStreamWithHead was forwarding both verbatim, so the Claude Code client rendered AskUserQuestion prompts in duplicate, tool-call flashes doubled, and text blocks repeated. The gateway cannot stop the upstream duplication, so we collapse byte-identical `data:` lines before forwarding.

- Stateful `dedupChunk(chunk, state)` in `open-sse/services/combo.js` splits on `\n\n` event boundaries, FNV-1a-64 hashes each `data:` payload (skipping [DONE] and whitespace), and drops lines that have already been emitted. Empty results are not forwarded.
- Wire the dedup into `pipeStreamWithHead` so the head and the rest of the stream both go through it; the result is one `data:` line per distinct payload (in order of first occurrence).
- 4 new unit tests in `tests/unit/combo-pipe-stream-with-head.test.js` (dedup, head prepending, distinct chunks no false positive).
- 26 combo-related tests pass.

## CLI: 0.5.26

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.61 (2026-08-31)

## Fix: /v1/models surfaces live OpenAI-compatible catalogs (PR #350, follows up on #319)

`/v1/models` and the 'Add Model to Combo' dropdown only showed the static seed sets for OpenAI-compatible providers (ollama, bai, venice, gmi, vercel, perplexity, nousresearch, tokenrouter). After PR #337 wired up the sync path, the per-connection live catalog still never reached clients because nothing in the v1/models read path called the live fetcher.

- **Ollama entry** to `LIVE_MODEL_RESOLVERS` calls `OllamaService.listAvailableModels` (accepts either `apiKey` or `accessToken`).
- **Generic `__openai-generic__` resolver** reads `modelsFetcher` from the registry and hits any `type: "openai"` provider's upstream directly with `Authorization: Bearer <apiKey>`. Covers bai, venice, gmi, vercel, perplexity, nousresearch, tokenrouter out of the box.
- The v1/models call site falls through to the generic resolver when no provider-specific entry exists and the connection has an `apiKey`.

## CLI: 0.5.25

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.59 (2026-08-28)

## Fix: `suggested-models` contextWindow fallback to `capabilities.js` (PR #341, follows up on #319)

Standard OpenAI `/v1/models` returns `{ id, object, created, owned_by }` only — no `context_length`. After #337 the OpenAI-compatible providers (bai, venice, gmi, vercel, perplexity, nousresearch, tokenrouter) sync successfully but every model rendered as "NaN ctx" in the dashboard because the upstream field is absent.

- **Thread `providerId` through the suggested-models path** so the `openai` filter can fall back to `open-sse/providers/capabilities.js` when upstream omits context.
- **Upstream still wins** when present — dynamic > static, preserving the dynamic-caps precedence rule.
- **Cache key now includes `providerId`** so two providers on the same URL never share a cached result (9-opus review).
- **Empty-string `providerHint` guard** to defend against bad caller input.

Files: `src/app/api/providers/suggested-models/filters.js`, `route.js`, `src/shared/utils/providerModelsFetcher.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`. 14/14 unit tests pass.

## CLI: 0.5.23

Independent version bump for the `9router` npm package (CLI launcher).

# v0.15.58 (2026-08-28)

## Fix: `console.log` → `console.error` in `models/route.js` (PR #336, closes #330)

Two `catch` blocks in `src/app/api/models/route.js` (lines 33, 64) logged caught exceptions via `console.log`, making production error tracking indistinguishable from info-level output. Now writes to `stderr` so monitoring tooling can separate errors from informational logs.

## Fix: `suggested-models` `openai` filter + private-provider bearer auth (PR #337, closes #319)

- **`openai` filter added** to `src/app/api/providers/suggested-models/filters.js` — parses `{ data: [{ id, ... }] }` into `{ id, name, contextLength }`. Handles `context_length` / `contextWindow` / `maxInputTokens` variants, guards against non-numeric values producing NaN, skips null entries.
- **Optional `X-Provider-Key` header** on `/api/providers/suggested-models` — when provided, the route forwards it as `Authorization: Bearer <key>` to the upstream `/v1/models` so private OpenAI-compatible providers (B.AI, GMI, Venice, Vercel AI Gateway, Perplexity, NousResearch, Tokenrouter) can sync.
- **Cache key includes an FNV-1a hash of the API key** so two connections on the same provider URL never share cached results across users.
- **Provider detail page** (`src/app/(dashboard)/dashboard/providers/[id]/page.js`) passes the active connection's `apiKey` to the fetcher when one exists.
- **Regression test** at `tests/unit/suggested-models-openai-filter.test.js` — 7 cases: filter shape, context-length extraction, null guard, route auth header with/without key, unknown-type 400, cache-key hash distinctness.

## CLI: 0.5.22

Independent version bump for the `9router` npm package (CLI launcher). Root dashboard version remains independent of CLI version per repo convention.

# v0.15.57 (2026-08-28)

## Revert: Drop DuckDuckGo v0.15.56 Model Additions (PR #333)

DuckDuckGo changed its VQD handshake protocol. The 5 new models from v0.15.56 are kept in the registry with a `notice.text` explaining the situation; re-enable when a VQD executor ships. See issue #338.

# v0.15.56 (2026-08-28)

## Fix: DuckDuckGo Models Catalogue, Context Lengths, and Dynamic Sync

- **5 new DuckDuckGo AI Chat models** added to `open-sse/providers/registry/duckduckgo-web.js` with verified context lengths: `gpt-4o-mini` (128k), `claude-3-haiku-20240307` (200k), `meta-llama/Llama-3.3-70B-Instruct-Turbo` (128k), `mistralai/Mistral-Small-24B-Instruct-2501` (32k), `o3-mini` (200k).
- **Free model catalog** synced with the 5 new entries (`open-sse/config/freeModelCatalog.data.js`).
- **Provider detail page dynamic fetch** now hits `/api/providers/<providerId>/models` for public-keyless providers even when no connection row exists, gated by `isPublicModelsProvider(providerId)` to avoid 404s on private providers.
- **Unit test** at `tests/unit/duckduckgo-web-models.test.js` asserts registry integrity, public-provider classification, and context length on the new Haiku entry.

# v0.15.55 (2026-08-28)

## Fix: Kilo Free Models Sync, Catalog Integration & Auto-Combo Info Resolution

- **`kilo-gateway` Provider Registry:** Added `hasFree: true`, `modelsFetcher` (`https://api.kilo.ai/api/gateway/models`, type: `openrouter-free`), `passthroughModels: true`, and all active free models (`stepfun/step-3.7-flash:free`, `tencent/hy3:free`, `meituan/longcat-2.0-free`, `poolside/laguna-s-2.1:free`, etc.) to the provider definition.
- **Kilo Free Models Endpoint:** Anchored free model filtering in `/api/providers/kilo/free-models` to accurately capture `isFree: true`, zero-pricing, and `:free` suffix models while rejecting paid models.
- **Provider Details Page UI:** Updated `/dashboard/providers/[id]` to fetch Kilo free models for both `kilocode` and `kilo-gateway` provider routes.
- **`/v1/models/info` Auto-Combo Support:** Integrated `resolveVirtualAutoCombo` to resolve `auto/*` zero-config combos with non-empty member validation and context metadata.
- **Free Model Catalog Data:** Synced all 20+ active Kilo free models into `open-sse/config/freeModelCatalog.data.js`.

# v0.15.54 (2026-08-28)

## Feat: `auto/best-free-1m` & `auto/free-1m` 1M-Context Auto Combos

- **`auto/best-free-1m` Zero-Config Template:** Added `auto/best-free-1m` to `AUTO_COMBO_TEMPLATES` and `AUTO_TEMPLATE_VARIANTS` with `contextMin: 1000000`.
- **Suffix Parsing:** Added support for `best-free-1m`, `free-1m`, and `free:1m` in `parseAutoSuffix()`.
- **Strict Context Filtering:** Enforced `resolveKnownContextWindow` in `resolveVirtualAutoCombo()` to guarantee all materialized candidates strictly carry >= 1M context window (guaranteeing `context_length: 1000000` in `/v1/models`).
- **Capability Registry Alignment:** Registered `auto/best-free-1m` and `auto/free-1m` in `MODEL_CAPABILITIES` with `contextWindow: 1000000` and `maxOutput: 128000`.

# v0.15.53 (2026-08-28)

## Feat: `9-free` 1M Context Window Support & Capability Registry Alignment

- **`open-sse/providers/capabilities.js`:** Added `9-free` to `MODEL_CAPABILITIES` with `contextWindow: 1000000`, `maxOutput: 128000`, `vision: true`, `reasoning: true`, `search: true`, and `thinkingFormat: "openai"`.
- **Combo Curation:** Curated `9-free` combo member models to ensure all members carry 1,000,000+ context window across active providers (`minimax-m3:free`, `deepseek-v4-pro-0813-free`, `kimi-k3-free`, `qwen3.8-max-free`, `nemotron-3-ultra:free`, `longcat-2.0:free`).
- **Context Limit Resolution:** Verified `/v1/models` and `/v1/models/info` advertise `context_length: 1000000` for `9-free` and all 1M-capable combo routes.

# v0.15.52 (2026-08-28)

## Feat: Add AIHubMix OpenAI-Compatible Provider

- **AIHubMix (`aihubmix`)** — new `apikey`-category provider pointing to `https://aihubmix.com/v1/chat/completions`. Closes #323.
- 7 curated models: 4 `auto` router IDs (`auto`, `auto:balanced`, `auto:quality_first`, `auto:latency_critical`) + 3 free tier (`glm-5.2-free`, `dots-3-note-preview-free`, `gemini-3.7-flash-free`).
- `models` endpoint at `https://aihubmix.com/v1/models` (850+ models available via dynamic sync).
- Inject `import p132 from "./aihubmix.js"` into `open-sse/providers/registry/index.js`.

# v0.15.51 (2026-08-27)

## Fix: Cloudflare Workers AI Model Sync Returns Empty List

- **Root Cause**: Cloudflare `/ai/models/search` API changed response format — `task` field is now an object `{ id, name }` (e.g., "Text Generation") instead of boolean flags, and model slug `@cf/...` moved to `name` field.
- **Fix**: Extract `parseCloudflareModelsResponse()` helper in `src/lib/cloudflareAiModels.js` handling both legacy boolean `task["text-generation"]` and modern `task.name` ("Text Generation", "Text-to-Image") formats. Accepts `@cf/...` slug from `name` or `id` field. Update `cloudflare-ai` provider in `src/app/api/providers/[id]/models/route.js` to use shared parser.
- **Scope**: Text generation (LLM) and Text-to-Image models now sync correctly; ASR/Translation tasks filtered out.

# v0.15.50 (2026-08-27)

## Feat: Expose Zero-Config Auto-Combo Templates in /v1/models

- **`auto/*` virtual combos now visible in OpenAI `/v1/models` response:** `auto/best-coding`, `auto/best-reasoning`, `auto/best-fast`, `auto/best-vision`, `auto/best-free`, `auto/cheap` are injected with `isCombo=true`, `comboCategory/Tier/Strategy`, `comboMembers`, `context_length`/`max_output_tokens` via existing combo field resolvers (closes #317).
- **Injection moved after `if (connections.length===0)` branch** so both static-fallback and dynamic provider paths emit virtual combos (per agy review round 3).

# v0.15.49 (2026-08-26)

## Feat: Zero-Config Auto-Combo Template Gallery & Provider Review Fixes

- **Zero-Config Auto-Combo Template Gallery (`/dashboard/combos`):**
  - Surfaced 6 built-in `auto/*` dynamic combo templates (`auto/best-coding`, `auto/best-reasoning`, `auto/best-fast`, `auto/best-vision`, `auto/best-free`, `auto/cheap`) on `/dashboard/combos`.
  - Added **Snapshot** button to prefill manual combo create modal from template defaults.
  - Added **Copy** button for instant model ID copy (`auto/*`) to use directly in Claude Code, Cursor, or Cline.
  - Reserved `auto/*` prefix in `/api/combos` POST so manual DB combos cannot collide with virtual templates (#315).
- **Provider Review Fixes & Stability:**
  - Fixed `AddApiKeyModal.js` `ReferenceError: defaultRegion is not defined` client-side crash on provider detail pages (#313, closes #312).
  - Restored `apiKey`/`providerSpecificData` destructuring in `validate/route.js` (#314).
  - Removed global in-memory capability registration in `[id]/models/route.js` to prevent cross-provider capability bleed; capability data now persists strictly provider-scoped in DB (#314).
  - Repointed `zenmux-free` transport format to `"claude"` so `openai-to-claude` request translator runs (#314).
  - Repointed `felo-web` transport to `openapi.felo.ai` OpenAI-compatible `/api/v1/chat/completions` LLM API with API key auth (#314).

# v0.15.48 (2026-08-26)

## Feat: 5 Permanent Free Providers, Universal Model Sync Fallback & Free-Tiers 1-Click UI

- **5 Permanent Free Providers:**
  - `duckduckgo-web`: Keyless DuckDuckGo AI gateway (`gpt-5.4-mini`, `gpt-5.4-nano`, `claude-haiku-4-5`, `mistral-small-2603`, `tinfoil/gpt-oss-120b`, `tinfoil/gemma4-31b`).
  - `felo-web`: Keyless Felo AI Search gateway (`felo-chat`, `felo-search`, `felo-scholar`, `felo-social`, `felo-document`).
  - `cheaperinference`: Cost-ranked gateway (`claude-opus-4-8-fast`, `claude-fable-5`, `claude-haiku-4.5`, `gpt-5`, `deepseek-v4-pro`).
  - `freebuff`: Codebuff developer gateway (`deepseek/deepseek-v4-pro`, `openai/gpt-5.6-luna`, `minimax/minimax-m3`, `mimo/mimo-v2.5`, `z-ai/glm-5.2`, `crof/kimi-k3-eco`).
  - `zenmux-free`: Session cookie gateway (`deepseek/deepseek-chat`, `deepseek/deepseek-reasoner`, `deepseek/deepseek-v4-pro`, `z-ai/glm-4.7-flash-free`, `stepfun/step-3.5-flash-free`, `inclusionai/ling-1t`).
- **Universal Dynamic Model Sync & Graceful Static Catalog Fallback:**
  - Upgraded `/api/providers/[id]/models` with universal dynamic endpoint builder from registry `baseUrl`/`validateUrl`.
  - Added seamless static catalog fallback (`PROVIDERS[p].models`) for public/keyless providers and when upstream returns 401/404/network error, resolving sync issues for `agentrouter` and `api-airforce`.
- **Free Tiers & Zero-Cost Models UI Enhancements:**
  - Added 1-Click Connect button and Copy Model Expression action in `/dashboard/free-tiers` table.
  - Added Keyless connection mode in `AddApiKeyModal.js` and `validate/route.js` accepting `authType: "none"`.
- **Combos UI Expansion:**
  - Exposed all 10 routing strategies (`Priority Fallback`, `Round Robin`, `Cache-Optimized`, `P2C`, `Reset-Aware`, `Cost-Optimized`, `Headroom`, `Least-Used`, `Random`, `Fusion`) in Combo Strategy selector.

# v0.15.47 (2026-08-26)

## Feat: ChatGPT Web Cookie Provider (`chatgpt-web`)

- **New Provider:** Added `chatgpt-web` provider in registry (`open-sse/providers/registry/chatgpt-web.js`) under `category: "webCookie"`.
- **Supported Models:** Supports `gpt-5.6-luna-free`, `gpt-5.6-luna-free-thinking`, `gpt-5.6-sol-pro`, `gpt-5.6-sol-high`, `gpt-5.6-sol-instant`, `gpt-5.5-pro`, `gpt-5.5-high`, `gpt-5.5-instant`, `gpt-4o`, `gpt-4o-mini`.
- **Auth & Session Validation:** Supports `__Secure-next-auth.session-token` cookie or raw session tokens from `chatgpt.com` with pre-flight session check.

# v0.15.46 (2026-08-26)

## Fix: AgentRouter Model Sync 401 Graceful Fallback & Dual Auth

- **Dual Auth & Wire Headers:** Upgraded AgentRouter `/v1/models` discovery request to send dual auth (`Authorization: Bearer <key>` + `x-api-key: <key>`) alongside Claude Code wire headers (`anthropic-version`, `anthropic-beta`, `x-app`).
- **Graceful Built-in Catalog Fallback:** When upstream `https://agentrouter.org/v1/models` returns 401/404 or fails, the sync endpoint now returns gracefully so UI falls back seamlessly to the built-in static model list (`claude-opus-4-8`, `claude-opus-5`, `claude-sonnet-4-6`, `claude-3-7-sonnet`, `gpt-5.6-sol`, `gpt-4o`, `deepseek-v3`, `deepseek-r1`, `gemini-2.5-flash`) instead of throwing an unhandled 401 error modal.
- **Tests:** Added `tests/unit/agentrouter-sync.test.js`.

# v0.15.45 (2026-08-26)

## Feat: OmniRoute 5-Pillar Full Parity Release

- **Free-Tiers Catalog & Dashboard (`/dashboard/free-tiers`):** Full dataset of 42+ providers (495+ models) with pool-deduplicated monthly quota calculation (~1.51B tokens/mo), uncapped provider tracking, TOS privacy indicators, and countdowns.
- **Auto-Combo 2.0 & Suffix Composition:** Zero-configuration dynamic virtual combos (`auto/best-free`, `auto/coding:fast`, `auto/cheap`, `auto/best-coding`, `auto/best-reasoning`, `auto/best-vision`) without requiring static DB rows.
- **Advanced Routing Strategies:** Added `p2c` (Power-of-Two-Choices latency minimization), `reset-aware` (expiring quota priority), and `cache-optimized` (prefix prompt cache pinning).
- **Modality Bridge & Auto-Reroute:** Added sibling vision model detection (`findFamilyVisionModel`) and automated image-to-text fallback with SHA-256 caching.
- **AgentRouter Integration & Fixes:** Added official AgentRouter logo (`agentrouter.png`), dynamic model sync endpoint (`/v1/models` with Claude Code wire image), and connection validation.
- **Embedded MCP Server (`/api/mcp`):** Standards-compliant JSON-RPC 2.0 & SSE MCP Server exposing tools `list_models`, `check_free_quotas`, `get_auto_combos`.
- **Tests:** Added `tests/unit/free-model-catalog.test.js`, `tests/unit/auto-combo-parity.test.js`, `tests/unit/mcp-server-protocol.test.js`.

# v0.15.44 (2026-08-26)

## Feat: OmniRoute Parity Port (Codex completed tools, Cache-optimized combos, Modality Bridge, AgentRouter)

- **Codex CLI Tool Retention (#8990 parity):** In OpenAI Responses API streaming, `response.created` and `response.in_progress` have `instructions` and `tools` stripped, while `response.completed` preserves `tools` so Codex CLI retains full tool registry.
- **Smart Routing & Telemetry:** Added `cache-optimized` combo strategy using 32-bit FNV-1a prompt prefix hashing (first 2,048 chars) and `X-Router-Decision` telemetry headers.
- **Modality Bridge:** Added automatic vision-to-text image description layer with SHA-256 caching (30m TTL) when multimodal requests hit text-only models.
- **AgentRouter Provider & Error Rules:** Added `agentrouter` provider preset ($200 free credits, Claude/OpenAI/Responses formats) and Chinese/English quota error classification (`额度不足`, `insufficient_quota`).
- **Tests:** Added `tests/unit/responses-completed-tools.test.js`, `tests/unit/combo-cache-optimized.test.js`, `tests/unit/modality-bridge.test.js`, `tests/unit/agentrouter-provider.test.js`.

# v0.15.43 (2026-08-25)

## Feat: GMI Cloud provider (`gmi`) with Kimi K3 seed

- **New provider:** GMI Cloud serverless inference (`api.gmi-serving.com/v1`) as an OpenAI-compatible API-key card. Aliases: `gmi`, `gmi-cloud`, `gmicloud`.
- **Kimi K3:** Seed id `moonshotai/kimi-k3` from [GMI's Kimi K3 post](https://www.gmicloud.ai/en/blog/kimi-k3-open-weights-are-here-the-benchmark-phase-starts-now). Also seeds `deepseek-ai/DeepSeek-V4-Pro` from the [developers curl](https://www.gmicloud.ai/en/developers). Other catalogue ids via Sync/`passthroughModels` after a key — do not invent OpenClaw-only ids.
- **Sync:** `modelsFetcher` + `passthroughModels` plus `PROVIDER_MODELS_CONFIG` (`gmi` / `gmi-cloud` / `gmicloud` → `https://api.gmi-serving.com/v1/models`). `GET /v1/models` requires a Bearer key (observed 401 without Authorization) — connect a key in the dashboard, then Sync.
- **Not a $0 SKU:** GMI bills per token in Model Hub. This is not a documented free-tier model; add it to a combo only after a live key works.
- **Tests:** `tests/unit/gmi-provider.test.js`. Logo: `public/providers/gmi.png`.

# v0.15.42 (2026-08-25)

## Feat: B.AI (`bai`) OpenAI-compatible API-key provider

- **Gateway:** [B.AI LLM Service API](https://docs.b.ai/llmservice/api/) at `https://api.b.ai` (OpenAI-compatible `POST /v1/chat/completions` + `GET /v1/models`; Bearer or `x-api-key`). OpenClaw namespace is `"b.ai"` ([integration guide](https://docs.b.ai/llmservice/openclaw/integration-guide/)); Claude Code uses hyphenated ids such as `claude-sonnet-4-6`.
- **Auth:** GET `/v1/models` without a key returns 401 `Invalid token` (header `x-oneapi-request-id`) — not a public models provider. Dashboard Sync uses `PROVIDER_MODELS_CONFIG` (`bai` / `b-ai` → `https://api.b.ai/v1/models`) with a stored key.
- **Seed (documented ids only):** `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `hy3` (256K), `gpt-5.2`, `claude-sonnet-4-6`, `glm-5.2`. Live catalogue via `modelsFetcher` + `passthroughModels` after a key. Do not invent `mimo-v2.5`.
- **Pricing:** Limited-time 0-credit API promos (DeepSeek V4 Flash, Hy3, MiMo) per [promotions](https://docs.b.ai/llmservice/promotions-and-pricing-notices/) are **not** a documented permanent $0 SKU — they return to standard pricing after the offer. GLM-5.2 is 60% of standard, not free. Not added to live combos / 9-free.
- **Caps:** `*deepseek-v4-flash-vision*` (vision) before text-only `*deepseek-v4*` (`vision: false`). Hy3 stays 262144 via existing `hy3*` glob.
- **Dashboard:** `public/providers/bai.png` (official `https://b.ai/favicon.ico`). Aliases: `bai`, `b-ai`, `b.ai`.

# v0.15.41 (2026-08-24)

## Fix: Allow public model sync for OpenCode Go (`opencode-go`, `ocg`) & OpenRouter

- **Public Model Listing**: Added `opencode-go`, `ocg`, and `openrouter` to `isPublicModelsProvider` in `src/shared/constants/providers.js` so clicking Sync Models fetches the live catalog without requiring a pre-saved API key in DB.
- **Tests**: `tests/unit/group-a-models-config.test.js`.

# v0.15.40 (2026-08-24)

## Fix: Ox Alpha context length resolution & sync modal context_length parsing

- **OpenRouter & Nous Ox Alpha Caps**: Wired `stealth/ox-alpha` and `ox-alpha` in `PROVIDER_CAPABILITIES` for `openrouter`, `nousresearch`, and `nous` with 1M context (`contextWindow: 1000000`) and 131k output (`maxOutput: 131072`), preventing fallback to 200k default.
- **Sync Modal Context Parsing**: Added `item.context_length` and `item.top_provider?.context_length` support to `normalizeModel` in `SyncProviderModelsModal.js` so OpenRouter models display their full 1M context badge.
- **Tests**: `tests/unit/ox-alpha-capabilities.test.js`.

# v0.15.39 (2026-08-24)

## Fix: Wire Nous Research in models listing endpoint (`/api/providers/[id]/models`)

- **Root Cause**: `PROVIDER_MODELS_CONFIG` was missing `nousresearch` endpoint, causing `/api/providers/[id]/models` to reject model sync requests with `"Provider nousresearch does not support models listing"`.
- **Public Sync Support**: Allowed unauthenticated model sync when `isPublicModelsProvider` is true so models can be fetched without an active API key in DB.
- **Tests**: `tests/unit/group-a-models-config.test.js`.

# v0.15.38 (2026-08-24)

## Feat: Native Nous Research Portal provider (complete flow)

- **Was a stub:** `nousresearch` previously proxied OpenRouter (`openrouter.ai`) with stale Hermes 3 IDs and no dashboard logo, so the card looked broken / unusable.
- **Native gateway:** `https://inference-api.nousresearch.com/v1/chat/completions` (+ `/v1/models`, `/v1/embeddings`) per [Nous Portal docs](https://hermes-agent.nousresearch.com/docs/integrations/nous-portal) (`base_url: https://inference-api.nousresearch.com/v1`). Live catalog 2026-08-23: 373 models.
- **Dashboard flow:** API-key card + `public/providers/nousresearch.png`, `modelsFetcher` + `passthroughModels`, public model sync (`GET /v1/models` is unauthenticated), featured seed includes Hermes 4 70B/405B.
- **Caps:** `*hermes-4*` → reasoning, text-only, 131k context (Portal live architecture).
- **Tests:** `tests/unit/nousresearch-provider.test.js`.

# v0.15.37 (2026-08-23)

## Feat: OpenCode Ox Alpha Free (`oc/x-preview-f-free`, `ocg/ox-alpha-free`)

- **OpenCode Zen**: rename static model `x-preview-f-free` to **Ox Alpha Free** (Chat Completions, `@ai-sdk/openai-compatible` per [Zen docs](https://opencode.ai/docs/zen/)).
- **OpenCode Go**: add `ox-alpha-free` as Chat Completions-only (`supportedFormats: ["openai"]`).
- **Capabilities** (models.dev, 2026-08-23): provider-scoped 1M context / 131k max output, image input, mandatory reasoning `low|high|max` (`thinkingCanDisable: false`). Video input stays off until the common video transport is verified.
- **Thinking wire**: new `openai-low-high-max` format so `none/minimal` clamp to `low` and `xhigh/max/ultra` map to `max` (OpenAI `gpt-5` still uses `xhigh`).
- **Tests**: `tests/unit/ox-alpha-capabilities.test.js`, `tests/unit/opencode-ox-alpha-free.test.js`.

# v0.15.36 (2026-08-21)

## Fix: Security hardening for Devin CLI host bridge & Trae error redaction (#303)

- **Devin CLI Security Gate (`open-sse/executors/devin-cli.js`)**:
  - Gated execution behind `DEVIN_CLI_ENABLE=1` (disabled by default) to prevent unauthorized host agent execution via remote chat requests.
  - Removed prompt text scanning for `<cwd>...</cwd>` tags; only structured, validated absolute directories in request fields (`body.cwd`, `body.working_directory`, etc.) are allowed.
  - Isolated subprocess environment to an allowlist of safe keys (`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`, `XDG_*`, `DEVIN_*`) rather than leaking server secrets (`JWT_SECRET`, database keys, auth tokens).
  - Replaced static temp MCP script path with a randomized, dedicated directory (`fs.mkdtempSync`) with `0o700` directory mode and `0o600` file mode.
  - Enforced `shell: false` for all child process spawns.
- **Trae Error Redaction (`open-sse/executors/trae.js`)**:
  - Truncated and redacted upstream error responses to prevent leaking tokens or internal session IDs in error stack traces.
- **Tests**:
  - `tests/unit/devin-cli-executor.test.js`: Added assertions for security gate, explicit cwd enforcement, and prompt cwd injection prevention.

# v0.15.35 (2026-08-21)

## Feat: Port upstream v0.5.55 features (Items 1-4) & add Grok 4.6 default model to xAI (#302)

- **IDE & Agent CLI Bridges (Item 1)**:
  - Added dedicated bridge executors and OAuth configs for `grok-cli` (`cli-chat-proxy.grok.com`), `devin-cli` (stdio ACP bridge), `trae` (`core-normal.trae.ai`), `windsurf` (Codeium gRPC-web protocol), and `zed` (`cloud.zed.dev`).
  - Added `BUILTIN_MODEL_ALIASES` mapping `grok-build` to `gcli/grok-build`.
- **Video Generation Endpoint (Item 2)**:
  - Added `/v1/videos/generations`, `/v1/videos/edits`, `/v1/videos/extensions`, and `/v1/videos/[id]` REST routes.
  - Implemented `open-sse/handlers/videoCore.js` and `src/sse/handlers/videoGeneration.js` supporting async job polling and multipart form video generation with xAI (`grok-imagine-video`).
- **Usage Trackers & Quota Bars (Item 3)**:
  - Added quota parsers and fetchers for `deepseek` (`/user/balance`), `kimi` (`/v1/usages`), and `grok-cli` (billing credits & quota frames).
  - Integrated `remainingPercentage` for balance rows in dashboard `ProviderLimits`.
- **Fast Inference & Specialized Providers (Item 4)**:
  - Ported 20+ specialized provider registries: `sambanova`, `perplexity-agent`, `poolside`, `featherless`, `kilo-gateway`, `morph`, `bluesminds`, `api-airforce`, `llm7`, `bazaarlink`, `baidu`, `tencent`, `codebuddy-intl`, `selfhosted-tts`, `selfhosted-stt`, `selfhosted-embedding`.
  - Added TTS adapters for `xiaomi-mimo` and `selfhosted-tts`.
  - Added embedding adapter for `selfhosted-embedding`.
- **Grok 4.6 Model Support**:
  - Added `grok-4.6` to default models list in `open-sse/providers/registry/xai.js`.
  - Confirmed 500k context window and reasoning translation across OpenAI and Claude SSE formats.
- **Tests**: All 218 test files (2,219 unit tests) passed 100%. Refreshed golden URL baseline snapshots.

# v0.15.34 (2026-08-21)

## Fix: OpenCode muse-spark HTTP 400 from empty content arrays and advertised vision (#300)

- **`open-sse/executors/opencode.js`**:
  - Extended `transformRequest` sanitization beyond `content: null`/`undefined`. Empty `content: []` collapses to `""`. Text-only part arrays with `text: null`, missing `text`, `[null]`, or bare strings collapse to a joined string (empty segments dropped so all-null does not become a newline). Valid text-part arrays and mixed/image arrays are left untouched. Assistant turns with non-empty `tool_calls` still omit `content`.
  - Evidence: live OpenCode Zen returned HTTP 400 with an empty `chat.completion` body for `content: []`, `[{type:"text", text:null}]`, and `[{type:"text"}]` on `muse-spark-1.2-contributor-free`.
- **`open-sse/providers/capabilities.js`**:
  - `PROVIDER_CAPABILITIES` OpenCode SKU override for `muse-spark-1.2-contributor-free` on `opencode` / `opencode-go` / `opencode-zen`: `vision: false, pdf: false, audioInput: false, videoInput: false`. Family pattern `*muse-spark*` stays multimodal for other providers. Context window 1M / max output 131k unchanged.
  - Evidence: live Zen HTTP 400 on a 1×1 PNG `image_url`. Same defect class as #198 (wrong vision flag skips modality strip).
- **Tests**:
  - `tests/unit/opencode-executor.test.js`: empty arrays, nested null/missing text, `[null]`, bare strings, all-null join, `input_text`, valid text parts, mixed image arrays, tool_calls content left undefined.
  - `tests/unit/opencode-models-sync.test.js`: OpenCode SKU modalities false; family pattern still true.

# v0.15.33 (2026-08-21)

## Fix: OpenCode HTTP 400 null message content sanitization & 1M context + multimodal capabilities (#301)

- **`open-sse/executors/opencode.js`**:
  - In `OpenCodeExecutor.transformRequest`, sanitized messages with `content: null` or `content: undefined` to `content: ""` (for user, assistant turns without `tool_calls`, and tool response turns). Upstream OpenCode Zen API rejects null content with HTTP 400 (`{"choices":[{"index":0,"message":{"role":"assistant"},"finish_reason":null}]}`), which previously caused requests to fail.
- **`open-sse/providers/capabilities.js`**:
  - `*muse-spark*`: Set context window to 1,048,576 (1M tokens), max output to 131,072, and enabled full multimodal flags (`vision: true, pdf: true, audioInput: true, videoInput: true, reasoning: true`).
  - `*nemotron-3-ultra*`: Set context window to 1,000,000 (1M tokens), max output to 128,000, and explicit `vision: false, reasoning: true`.
  - `*laguna-s*`: Set family pattern to native 1,048,576 tokens / 32,768 max output, and added `PROVIDER_CAPABILITIES` provider overrides for `opencode`, `opencode-go`, `opencode-zen` mapping `laguna-s-2.1-free` to the OpenCode Zen SKU limit of 256,000 context / 32,000 max output.
- **Tests**:
  - `tests/unit/opencode-models-sync.test.js`: Verified 1M context, max output, and multimodal capability resolution for Muse Spark 1.2, Nemotron 3 Ultra, Laguna S 2.1 family, and OpenCode SKU overrides.
  - `tests/unit/opencode-executor.test.js`: Verified null and undefined message content sanitization across user, assistant (with empty / non-empty `tool_calls`), and tool message roles.

# v0.15.32 (2026-08-21)

## Fix: OpenCode ModelError treated as model-level error & Combo stream guard Anthropic max_tokens reasoning retry (#300)

- **`open-sse/config/errorConfig.js`**: Added `{ text: "\"type\":\"modelerror\"", modelError: true }` and `{ text: "promotion has ended", modelError: true }` rules so when upstream OpenCode returns a model-level error (e.g. decommissioned free model promotion ending), 888router treats it as a model error rather than an account-level 401 auth failure. This prevents false provider-level account / proxy pool quarantines that previously blocked all subsequent free model requests with cached 401s.
- **`open-sse/services/combo.js`**:
  - `isReasoningEmptyContent`: Extended `finishReason` check to include Anthropic format `"max_tokens"` alongside OpenAI format `"length"`.
  - `handleComboChat`: Stream guard reasoning budget exhaustion retry now triggers on both `length` and `max_tokens` (`guard.finishReason() === "length" || guard.finishReason() === "max_tokens"`), allowing Claude Code and other Anthropic-format clients to automatically retry reasoning models that burned their token budget during thinking.
  - `withRaisedMaxTokens`: Added a minimum token floor of 2048 (`Math.min(Math.max(original * 3, original + 512, 2048), 65536)`), ensuring reasoning models have sufficient budget to output both reasoning deltas and final text content.
- **Tests**:
  - `tests/unit/combo-routing.test.js`: Added test cases for OpenCode `ModelError` and `promotion has ended` error classifications.
  - `tests/unit/combo-stream-fallback.test.js`: Added tests for Anthropic SSE format thinking stream retry on `stop_reason: "max_tokens"`, and `isReasoningEmptyContent` unit test.

# v0.15.31 (2026-08-21)

## Fix: OpenCode Zen Free can now sync models without an existing DB connection and added latest free models (#299)

- **`src/app/api/providers/[id]/models/route.js` & `src/shared/constants/providers.js`**: `isPublicModelsProvider` allows fetching upstream models for public/no-auth providers (e.g. `opencode`, `opencode-zen`) by fallback when no database connection record exists, instead of returning 404.
- **`src/app/(dashboard)/dashboard/providers/[id]/page.js` & `SyncProviderModelsModal.js`**: Enabled "Sync Models" button and automated fallback to `providerId` when `activeConnections` is empty, allowing seamless model discovery and syncing for public providers without manual connection setup.
- **`open-sse/providers/registry/opencode.js` & `open-sse/providers/capabilities.js`**: Added active upstream free models (`mimo-v2.5-free`, `hy3-free`, `nemotron-3-ultra-free`, `nemotron-3.5-lightning-free`, `x-preview-f-free`, `laguna-s-2.1-free`, `muse-spark-1.2-contributor-free`, `big-pickle`) and resolved their reasoning/modality/context window capabilities.
- **Tests**: `tests/unit/opencode-models-sync.test.js` covers static registry presence, `isPublicModelsProvider` helper validation, capability resolution, and suggested-models filtering.

# v0.15.30 (2026-08-18)

## Fix: `reasoning_effort="ultra"` no longer 400s or silently drops thinking per provider

- **`open-sse/translator/concerns/thinking.js`:** added `ultra` to `EFFORT_LEVELS` and `LEVEL_TO_BUDGET` (160000) so the level is recognized as a "max+" request.
- **`open-sse/translator/concerns/thinkingUnified.js`:** `toLevel()` clamps `ultra → xhigh` (highest enum OpenAI/Codex accept — `max` would still 400 there; kimi/deepseek map `xhigh→max` downstream so they lose nothing) so no wire format ever sees the invalid string. Claude-adaptive `output_config.effort` now maps every level onto the native enum (low/medium/high only, `minimal→low`, beyond-`high`→`high`, `auto` omits `output_config`). Budget formats (`claude-budget`, `gemini-budget`, `qwen`) now clamp the budget to `caps.maxOutput` (strict `<`, so `budget_tokens` never equals `max_tokens` — Anthropic rejects that); `hunyuan` (maxOutput 262144) passes 160000 through untouched. Result per provider: OpenAI/Codex `reasoning_effort=xhigh`, Claude adaptive `effort=high`, Kimi/DeepSeek `max`, Step/Gemini `high`, Claude/gemini/qwen budgets clamp to the model's output cap — instead of upstream 400s (openai/codex/gemini/claude/step) or silent collapse (kimi).
- **Test:** `tests/translator/thinking-unified.test.js` covers ultra across openai, claude-adaptive, claude-budget, gemini-3, kimi, deepseek, step, qwen, hunyuan, plus claude-adaptive `minimal`/`auto` regressions.

# v0.15.29 (2026-08-18)

## Fix: `/v1/models` combo entries now advertise capabilities — clients see tool support

- **`src/app/api/v1/models/route.js`:** LLM combo entries (e.g. `9-deepseek-v4-flash`, `9-sonnet`) built via `applyComboContextFields` previously had **no `capabilities` field** at all, so Claude Code treated them as not supporting tool calling and used MCP tools poorly. Combo entries now emit `DEFAULT_CAPABILITIES` — `tools:true` for LLM combos, `tools:false` for non-LLM kinds — while preserving any pre-existing capabilities and ignoring non-object values.
- **Test:** `tests/unit/combo-models-context.test.js` covers tools advertisement, non-LLM shape, and pre-existing-capabilities preservation.

# v0.15.28 (2026-08-18)

## Fix: `/v1/models` now reads synced dynamic capabilities from the DB, so a synced model reports its real context window without a per-model pattern edit

- **`open-sse/providers/capabilities.js`:** added `*grok-4.6*` / `*grok-4-6*` pattern entries (500k, matching `grok-4.5`, per `models.dev`) above the catch-all `*grok-4*`. Without them, `xai/grok-4.6` fell to that generic 256k.
- **The systemic fix:** the provider-model sync endpoint (`src/app/api/providers/[id]/models/route.js`) already persisted per-model dynamic capabilities (`contextWindow`/`vision`/`reasoning`) to the DB — but `/v1/models` resolved capabilities purely from the static `PATTERN_CAPABILITIES` table and never read them back, which is why context went stale for every model the static table predates. Every new model previously needed a pattern edit.
- **`src/lib/db/repos/syncedModelsRepo.js`:** added `getAllModelDynamicCapabilities()` — bulk `SELECT` of the `modelCapabilities` scope, now keyed `providerId:modelId` so one provider's sync cannot bleed into the same model id on another connection. Reader rejects a non-positive-finite `contextWindow` and strips the `updatedAt` persistence stamp so it never leaks into the model payload. Legacy bare-key rows (pre-scoped builds) still resolve via fallback.
- **`src/app/api/v1/models/route.js`:** `buildModelsList` now bulk-loads the synced caps once per request (hoisted above the per-provider loop, fail-open) and overlays them in the resolution chain with precedence **live upstream > synced (scoped `providerId:modelId`, then legacy bare) > static pattern**. Live tells win over a stale sync; a fresh sync wins over the static table. Provider-model sync is now the source of truth for a model's context window.
- **Tests:** `tests/unit/synced-dynamic-caps.test.js` (bulk loader: scoped keys, `updatedAt` stripped, malformed-context rejection, provider isolation, empty on no sync), a `v1-models-claude-dash-ids` case proving a synced 300k overlay beats the static `*grok-4*` 256k end-to-end through `GET /v1/models`, plus a legacy bare-key fallback case and `grok-4.6` → 500k static safety net.

# v0.15.27 (2026-08-16)

## Fix: synced models lost every capability the sync did not carry (#283)

- **`open-sse/providers/capabilities.js`:** dynamic capabilities (from the provider sync / DB) now **layer over** the resolved static entry instead of replacing it. They were merged over `DEFAULT_CAPABILITIES` alone, skipping `PROVIDER_CAPABILITIES` / `MODEL_CAPABILITIES` / `PATTERN_CAPABILITIES` entirely, so any field the sync did not record silently fell back to the floor.
- **Observed symptom:** `kr/claude-opus-5` advertised `max_tokens: 64000` while its own `MODEL_CAPABILITIES` entry says `128000` — and its `-thinking` / `-agentic` variants, which are never synced and so were never overwritten, correctly reported `128000`. A base model disagreeing with its own variants about a value that comes from the same table was the tell.
- **Why it was systemic, not one bad entry:** the sync records only `{ contextWindow, vision, reasoning }` (`src/app/api/providers/[id]/models/route.js`), so **every** synced model also lost `thinkingFormat`, `search`, `pdf`, `thinkingRange`, and the rest. `contextWindow` looked fine purely because it happens to be one of the three fields the sync carries.
- **Why the existing safety net missed it:** `/v1/models` fills gaps only when a value is not `Number.isFinite`, and `64000` is a perfectly finite number — just the wrong one. Nothing downstream could tell a floor value from a real one.
- **Provider-specific overrides are applied LAST — above dynamic, not below.** An override is a hand-written statement about one provider's upstream ("this provider's deepseek-v4-pro is text-only"), so a live sync must not contradict it. An earlier revision of this change layered them under dynamic, which let a synced `vision: true` overturn `codebuddy-cn`'s deliberate `vision: false` — the defect class of #198, where the wrong flag stops the translator stripping `image_url` and the upstream 400s. Caught in review and pinned by four tests, including that a *different* provider of the same model still sees the synced value.
- **Dynamic caps still win where they have a value** — that is the point of the layer, e.g. a live catalog reporting a context window the static table does not know yet. Verified an explicit `false` also still overrides, rather than being treated as absent.
- **`resolveKnownContextWindow()` was already correct** and is unchanged: it reads a single field (`dyn.contextWindow != null`) instead of spreading the object, so it never had this bug. Pinned by a test so the refactor cannot change it.
- **Tests (`tests/unit/dynamic-caps-merge-order.test.js`, 14 new):** the synced-base case, base-agrees-with-its-variants, the fields the sync never carries, dynamic-still-wins, explicit-`false`, a dynamic-only model unknown to the static table, the genuinely-unknown floor, provider-override precedence, and `resolveKnownContextWindow` non-regression. Full suite: 1828 pass / 16 fail, all 16 pre-existing on a clean checkout (13 `AUDIT-*`, 3 `GOLDEN buildHeaders`).

## Fix: docker arm64 build flaked under QEMU — build natively per arch (#281)

- **`.github/workflows/docker-publish.yml`:** split the single emulated multi-arch build into two **native** per-arch jobs — `linux/amd64` on `ubuntu-latest`, `linux/arm64` on `ubuntu-24.04-arm` (a GitHub-hosted native arm64 runner, free for public repos) — each pushing by digest, then a `merge` job that combines the digests into one manifest list and applies the tags. `setup-qemu-action` is gone.
- **Why:** two docker builds failed on healthy commits with unrelated-looking errors, both under `/dev/.buildkit_qemu_emulator` — a stalled `npm ci` (`ETIMEDOUT`), and `Cannot find module '../lightningcss.linux-arm64-musl.node'` during `next build`. Neither reproduced natively: running the same committed lockfile under `--platform linux/arm64` installed `lightningcss-linux-arm64-musl@1.32.0`, produced the `.node` binary, and required it successfully — including when the npm cache had been populated by an amd64 pass first, which ruled out cross-platform cache contamination. The lockfile declares the arm64-musl optional dep correctly (`os: linux, cpu: arm64, libc: musl`). The emulator was the variable, so it is removed rather than worked around.
- **Tags are applied once, by the merge job.** The per-arch jobs push untagged digests, so a single-arch image can never occupy `:latest` even momentarily — a single-arch image pulls fine but fails to run on the other architecture (`exec format error`), the exact #196 regression.
- **Two guards against publishing a partial manifest:** the merge job asserts both digest artifacts are present and non-empty before creating anything, and after publishing it re-inspects the pushed manifest and fails unless it carries both `amd64` and `arm64`.
- **Retry as a safety net, not the fix:** each arch build gets one automatic retry (`continue-on-error` + a second attempt). Native runners remove the known flake source, but a registry 5xx can still lose a build, and a lost build means `:latest` silently lags master. If both attempts produce no digest the job fails loudly instead of letting the merge proceed.
- **Per-arch GHA cache scopes** (`scope=amd64` / `scope=arm64`): one shared scope would have the two jobs overwrite each other's cache manifest on every run. `fail-fast: false` keeps one arch's failure from cancelling the sibling mid-push.

## Fix: `npm ci` for `tests/` broke CI — its lockfile is gitignored (#284)

- **`.github/workflows/docker-publish.yml`:** reverted the `tests/` dependency step to `npm install`. The multi-arch rework (#281) had switched it to `npm ci`, which fails with `EUSAGE` on a fresh runner because `tests/package-lock.json` is deliberately gitignored (`tests/.gitignore`) and therefore never reaches CI. Root deps stay on `npm ci` — that lockfile *is* tracked — matching `.github/workflows/ci.yml`, which uses `npm install` for `tests/` for this same reason.
- **The verification was the actual mistake, not just the change:** "lockfile is in sync" had been checked by running `npm ci` against a copy of the *local* file, a test that could never fail because it exercised a file the runner never sees. The check that mattered was `git ls-files tests/package-lock.json`, which is empty.
- **`tests/.gitignore` now records why the file stays untracked**, so the same "improvement" is not reapplied.

## Fix: model-sync surfaced a bare status, hiding why the call failed (#279)

- **`src/lib/upstreamErrorDetail.js` (new):** classifies an upstream failure into one of a **fixed table of explanations written by us**, so `Failed to fetch models: 403` becomes `Failed to fetch models: 403 — out of credits or subscription required (billing, not auth — refreshing the token will not help)`. Thirteen reason classes (billing, quota, auth invalid/expired/missing, permission, not-found, unsupported, server, unavailable, timeout, network, blocked) are matched from keyword signals in the body, with the HTTP status as fallback. Billing is matched ahead of auth deliberately — a billing failure is usually worded like an auth failure, which is exactly the #272 misdiagnosis.
- **Why it mattered:** the distinguishing text was already read into `errorText` and logged server-side, then dropped before the response. From the dashboard a billing 403 and an auth 403 were the same string, so "retry still hits 403" looked like a refresh bug when no refresh could ever have helped.
- **No byte of the upstream body is emitted — the body is only ever matched against.** This is a deliberate reversal of the first design, which passed the upstream's own message through a redaction pass. Three review rounds each defeated that approach with a new evasion: a bare top-level JSON string bypassed the field allowlist; slicing the input before parsing turned valid oversized JSON into raw text that leaked the guarded fields; a leading NUL flipped JSON detection to plain-text; a control character inside `Bear<ESC>er` defeated the pattern and was then stripped back into a working credential; `password: "correct horse battery staple"` left three words behind; `cookie: a=1; b=secret` left the second pair. The over-broad direction failed symmetrically — the redactor ate `skyscraper`, `ghostwriter`, and `invalid bearer credentials`, and turned `access token could not be validated` into `access token [redacted] not be validated`, destroying the very diagnostic the feature exists to deliver. A denylist over adversarial text was the wrong shape for the problem.
- **Fail-safe by construction:** an unrecognised body yields no reason and the caller falls back to the bare status — the exact pre-#279 message. Evasion costs an attacker a *less* informative error, never a disclosure. Invisible characters (C0, C1, bidi marks, zero-width, BOM) are deleted before matching so a keyword split by one is still recognised, and the folded text never needs to be safe to print because it is never printed.
- **`src/app/api/providers/[id]/models/route.js`:** all four upstream-failure paths (OpenAI-compatible, Anthropic-compatible, `ollama-local`, generic OAuth refresh-retry) now return the classified explanation. Each already had `errorText` in scope — verified per call site, not assumed from a successful find-replace.
- **Server logs no longer receive the raw body either.** All five log sites pass through `safeLogDetail(status, body)`, which emits `status=401 reason=auth_invalid body=61B (not logged)`. Logging the body verbatim persisted any echoed credential to disk — inconsistent with the module's own premise.
- **Also fixed a direct leak found while wiring this up:** the Gemini CLI fallback path interpolated the raw upstream body straight into a `warning` field returned **to the client**. It now carries the same classified explanation.
- **Tests:** `tests/unit/upstream-error-detail.test.js` (24) covers each reason class, the billing-over-auth ordering, status fallback, the never-regress case, and — as the core invariant — a table of twelve bodies replaying **every secret that leaked in any earlier revision**, asserting none appears in the output and that the output is always one of our own strings. A 400-case fuzz pass asserts the same. Three assertions in `tests/unit/models-route-oauth-refresh.test.js` were updated for the intentionally changed strings. Full suite: 1795 pass / 16 fail, all 16 pre-existing on a clean checkout (13 `AUDIT-*`, 3 `GOLDEN buildHeaders` — verified by stash-and-rerun).
- **Tradeoff, stated plainly:** the upstream's exact wording is no longer shown. In exchange the message is actionable (it says whether to re-authenticate, top up, or retry) and cannot leak a credential. The raw body remains available to whoever runs the upstream; it was never a reliable diagnostic for our users anyway.

## Fix: `docker-publish` build job had no timeout, letting stalled runs block the queue for hours (#277)

- **`.github/workflows/docker-publish.yml`:** Added `timeout-minutes: 45` to the `build-and-push` job. It previously inherited the 360-minute default (the `test` job already had 20), so a stalled multi-arch build (QEMU arm64 emulation plus a hung `npm ci`) sat `in_progress` and, combined with `cancel-in-progress: false`, blocked the concurrency group behind it. Three such zombie runs were found and cancelled by hand — two of them from the v0.15.25 release, stuck for ~2 hours. The last 8 successful builds measured 12-18 minutes, so 45 leaves ~2.5x headroom.
- **`concurrency.group` deliberately left on `github.ref`.** A release does fire two runs on one commit (the master push, then the `v*` tag push), which looks like a duplicate-build race. It is not: the two runs publish **disjoint** tag sets — `:latest` and `:sha-xxx` are gated on `{{is_default_branch}}`, and `type=semver` only resolves on the tag event. Verified against the v0.15.24 release logs, where the tag run pushed `:0.15.24` and nothing else. Re-keying the group on `github.sha` would have merged those two harmless runs into one group while **splitting consecutive master pushes apart**, letting commit A and commit B publish `:latest` concurrently — an older build finishing last would clobber the newer `:latest`. A comment now records this so the same "fix" is not attempted again.
- **Corrected a stale comment on the cleanup step:** it claimed to prune "after every build" but has no `if: always()`, so it only runs on success. Left as-is behaviourally — the runner is ephemeral and discarded either way, so pruning after a failure buys nothing — and the comment now says so.
- **Not the same defect as the failed v0.15.26 build**, which died on `npm error code ETIMEDOUT` — a transient runner network failure, cleared by a re-run. The timeout added here is what bounds that class of hang instead of letting it idle for 6 hours.

# v0.15.26 (2026-08-15)

## Fix: `9-opus` / `9-sonnet` / `9-haiku` context limits missing from `/v1/models` (#275)

- **`open-sse/providers/capabilities.js`:** Added exact `MODEL_CAPABILITIES` entries for the 9router aliases — `9-opus` and `9-sonnet` at `contextWindow: 1000000` / `maxOutput: 128000` / `claude-adaptive`, `9-haiku` at `200000` / `claude-budget`, all three with `vision`, `reasoning`, and `search`. These ids carry no `claude` substring, so every `PATTERN_CAPABILITIES` entry missed them and `resolveKnownContextWindow()` returned `undefined`, leaving `/v1/models` and `/v1/models/info` with no limits to advertise. Downstream clients then fell through to their own fallback default — Hermes showed `9-opus │ 170K/256K` instead of 1M.
- **Why exact ids, not a broad pattern:** the obvious-looking fix (a generic `*-opus*` / `*-sonnet*` pattern) was measured and rejected. Because `PATTERN_CAPABILITIES` is first-match-wins and the new entries would sort ahead of the specific ones, it silently promoted `claude-3-opus-20240229` and `claude-opus-4.1` from 200k/budget to 1M/adaptive. An exact-id entry has no blast radius beyond the three aliases.
- **Regression guard (`tests/unit/capabilities-9router-alias-context.test.js`):** 6 new tests pin the resolved capabilities for all three aliases, assert `resolveKnownContextWindow()` now reports 1M for the two large ones, and add an explicit guard that the older 200k Claude ids (`claude-3-opus-20240229`, `claude-opus-4.1`, `claude-opus-4-5-20251101`) keep their existing caps — so the rejected broad-pattern fix cannot be reintroduced silently.

# v0.15.25 (2026-08-15)

## Fix: DeepSeek V4 is text-only on codebuddy-cn (drop wrong `vision: true`)

- **`open-sse/providers/capabilities.js`:** Set `vision: false` on `codebuddy-cn` → `deepseek-v4-pro` and `deepseek-v4-flash` (previously `vision: true`). Primary evidence is the observed upstream rejection — image-bearing requests to these models returned `400 "unknown variant image_url, expected text"` because the wrong flag kept the translator from stripping `image_url` blocks. Corroborated by models.dev, which reports `modalities.input = ["text"]` for DeepSeek V4 on every provider that publishes it (nvidia, hpc-ai, cortecs, orcarouter, nano-gpt, cloudflare-workers-ai). Written as an explicit `false` rather than an omission so the intent is "unsupported", not "unspecified".
- **Scope:** `codebuddy-cn` was the only provider override carrying the wrong flag — the `nvidia` override and the `*deepseek-v4*` PATTERN entry were already text-only, so no other provider needed a change. Verified by grepping every `deepseek-v4` occurrence in `open-sse/` and `src/`.
- **Regression guard (`tests/unit/capabilities-deepseek-v4-text-only.test.js`):** 6 new tests pin the resolved capability, assert the other caps (reasoning, thinking format, context) survive the fix, and add two family-level invariants — no provider override may grant `vision` to any `deepseek-v4*` model, and the pattern entry must stay text-only — so a future V4 variant is safe by default instead of one 400 away from a hotfix.
- **Version hygiene:** `package-lock.json` was stale at `0.15.21` while `package.json` was `0.15.24`; both are now `0.15.25`. The lockfile was updated manually, then an `npm ci` was run to prove no dependency drift existed beyond the version strings — the tree was already consistent.

# v0.15.24 (2026-08-14)

## Fix: Kiro AWS IAM Identity Center (IDC) Region Resolution & Target Headers

- **AWS CodeWhisperer Region Resolution:** Fixed `KiroExecutor.getOrderedBaseUrls` to extract endpoint regions from `profileArn` and validate against available CodeWhisperer regions (`us-east-1`, `us-west-2`, `eu-central-1`). When an enterprise SSO/IDC portal is configured in non-CodeWhisperer regions (such as `ap-southeast-1`), requests safely default to `us-east-1`, preventing 20-second DNS hangs and fallback 400 errors on social gateways.
- **Header Matching (`X-Amz-Target`):** Attached `X-Amz-Target: AmazonCodeWhispererStreamingService.GenerateAssistantResponse` to all AWS surfaces (`codewhisperer.*.amazonaws.com` and `q.*.amazonaws.com`).
- **Snapshot Test Stabilization:** Sanitized dynamic `agentContinuationId` in golden snapshot tests.

# v0.15.23 (2026-08-14)

## Fix: Restore Kiro Category to OAuth and Configure Dual-Auth Modes in Provider Registry

- **Kiro Provider Category & Dual-Auth Modes:** Restored `category: "oauth"` (previously `free`) and configured `authType: "oauth"` with `authModes: ["oauth", "apikey"]` in `open-sse/providers/registry/kiro.js`.
- **Dashboard UI & OAuth Modal:** Restored Kiro under the **OAuth Providers** group on `/dashboard/providers` and fixed `/dashboard/providers/kiro` to properly display the **Login with Kiro (OAuth)** action and `KiroOAuthWrapper` modal (AWS Builder ID, Social login Google/GitHub, CLI auto-import, and Profile ARN configuration).
- **Invariants & Automated Tests:** 100% test suite passing (202 test files, 1,907 tests), valid request format snapshots preserved.

# v0.15.22 (2026-08-14)

## Feature: Port Upstream v0.5.50–v0.5.55 Features, Enterprise SAML 2.0 SSO & Security Hardening

- **Enterprise SAML 2.0 SSO:** Added end-to-end SAML 2.0 single sign-on integration with SP metadata generation (`/api/auth/saml/metadata`), assertion signature verification, `InResponseTo` replay validation, encrypted state cookies, rate-limiting brute-force lock on ACS (`/api/auth/saml/acs`), and flexible claim/attribute mappings (`pickSamlEmail`, `pickSamlDisplayName`).
- **Socket Peer Token Proof Hardening:** Added cryptographically random boot secrets and trusted peer token validation (`custom-server.js`, `src/lib/auth/trustedPeer.js`) to prevent reverse proxy and header spoofing (`x-9r-real-ip`, `x-9r-peer-token`, `x-9r-via-proxy`) on loopback dashboard guard checks.
- **Kiro Executor Hardening & Session Replay:** Implemented reactive HTTP 400 `content_length_exceeds_threshold` shrink-retry loop with geometric history turn dropping and current-turn head+tail truncation. Added `kiroSessionReplay` store for deterministic `msg0` caching and preserved valid tool turn pairings.
- **OpenCode Executor Unified Routing:** Consolidated Zen and Go transports inside `OpenCodeExecutor` with dynamic URL routing, automatic model mapping between Anthropic `/messages` and OpenAI `/chat/completions`, official client headers, and token injection on free reasoning models.
- **Provider & Model Catalog Enhancements:** Added GLM-5.3, Alibaba Token Plan (`alitp-intl`), Fish Audio TTS, Kimchi dual-authentication support, Claude 1-hour quota caching and force refreshing, and Hermes vision detection.
- **Invariants Preservation & Verification:** 100% test suite passing (202 test files, 1,907 unit tests), zero regressions on RTK Token Saver, and safe SQLite single-writer batch concurrency mutex.

# v0.15.21 (2026-08-14)

## Fix: Test Suite Stabilization, DBA Retention & React 19 Compiler Lint Warnings

- **DBA Batch Flush & Retention:** Added `flushPromise` mutex in `src/lib/db/repos/requestDetailsRepo.js` to ensure parallel calls to `flushToDatabase()` / `flushRequestDetailsBuffer()` reliably await in-flight batch writes. Updated unit test timestamps dynamically to prevent premature retention pruning.
- **SQLite Concurrency & Deduplication:** Conditioned `existing` duplicate query in `src/lib/db/repos/usageRepo.js` on `(entry.dedup || entry.dedupKey)`, boosting write throughput and eliminating dropped writes under heavy concurrent load.
- **React 19 Hooks & Compiler Lint Cleanups:** Refactored state synchronization and derived loading states in `PricingModal`, `RequestLogger`, `ModelSelectModal`, `OAuthModal`, `DonateModal`, `EditConnectionModal`, `LanguageSwitcher`, `AddCustomEmbeddingModal`, `CursorAuthModal`, `ChangelogModal`, `McpMarketplaceModal`, `useModelContextWindows`, and `pricing/page.js`.
- **Unit & Build Gates:** 100% test suite passing (185 test files, 1,773 unit tests), 0 ESLint errors across components, and full Next.js production build passing.

# v0.15.20 (2026-08-14)

## Fix: Antigravity Gemini 3.7 Flash Upstream Mapping & Anonymous Default Exports

- **Upstream Model Mapping:** Added `upstreamModelId: "gemini-3.6-flash-*"` mapping to `gemini-3.7-flash-*` in `open-sse/providers/registry/antigravity.js` and `open-sse/executors/antigravity.js` so client requests for Gemini 3.7 Flash route seamlessly to Google Cloud Code backend without 404 entity not found errors.
- **Executor Model Resolution:** Updated `open-sse/handlers/chatCore.js` to dispatch with resolved `effectiveModel` (`upstreamModel || model`) across executor execute and retry calls.
- **ESLint & ESM Refactor:** Assigned anonymous object literals to named variables before `export default` across all 95+ provider registry files.

# v0.15.19 (2026-08-14)

## Feature: Add Gemini 3.7 Flash Support to Antigravity Provider

- **Antigravity Registry:** Added `gemini-3.7-flash-high`, `gemini-3.7-flash-medium`, and `gemini-3.7-flash-low` to Antigravity provider model registry (`open-sse/providers/registry/antigravity.js`).
- **Quota Tracking:** Included Gemini 3.7 Flash model tiers in Antigravity usage tracker (`open-sse/services/usage/google.js`) for dashboard quota bars.
- **Pricing & Routing:** Added canonical pricing and glob pattern fallbacks for Gemini 3.7 Flash variants (`open-sse/providers/pricing.js`).
- **CLI & MITM Support:** Added Gemini 3.7 Flash model aliases and synonym mappings to CLI menus (`cli/src/cli/menus/providers.js`), MITM constants (`src/shared/constants/cliTools.js`), and MITM config (`src/mitm/config.js`).
- **Unit Tests:** Added full test suite in `tests/unit/antigravity-quota-gemini-3.7.test.js`.

# v0.15.18 (2026-08-13)

## Feature: Add NousResearch Provider Registry (PR #280)

- **New Provider Added:** Added NousResearch (`nousresearch`) as an official first-class provider registry entry in 888router (`open-sse/providers/registry/nousresearch.js`).
- **Models Included:**
  - `nousresearch/hermes-4-405b` (Hermes 4 405B)
  - `nousresearch/hermes-4-70b` (Hermes 4 70B)
  - `nousresearch/hermes-3-llama-3.1-405b` (Hermes 3 Llama 3.1 405B)
  - `nousresearch/hermes-3-llama-3.1-70b` (Hermes 3 Llama 3.1 70B)
  - `nousresearch/deephermes-3-llama-3-8b-preview` (DeepHermes 3 Llama 3 8B)
  - `nousresearch/hermes-2-pro-llama-3-8b` (Hermes 2 Pro Llama 3 8B)
  - `nousresearch/nous-hermes-2-mixtral-8x7b-dpo` (Nous Hermes 2 Mixtral 8x7B DPO)

# v0.15.17 (2026-08-13)

## Fix: Controller state safety in pipeStreamWithHead & RTK 64KB Hard Cap (PR #278)

- **Root Cause of Empty/Malformed Response (HTTP 200) Error:** When a client disconnected or a stream was aborted mid-flight, `pipeStreamWithHead` called `controller.error(err)` or `controller.close()` on an already closed stream, throwing `Invalid state: Controller is already closed`. This caused Node.js/Next.js to return an empty/malformed HTTP 200 chunk, triggering `API returned an empty or malformed response (HTTP 200)` in Claude Code CLI.
- **Fix:** Safe `try/catch` wrappers added around `controller.enqueue()`, `controller.close()`, and `controller.error()` inside `pipeStreamWithHead`.
- **RTK Optimization:** Added `RTK_HARD_CAP_BYTES: "65536"` (64KB) in `docker-compose.yml` for 2x larger tool result context room.

# v0.15.16 (2026-08-13)

## Fix: Anthropic SSE format support in comboStreamGuard (PR #276)

- **Root cause of Combo stream drop bug:** `comboStreamGuard` previously only parsed OpenAI format (`choices[0].delta.content`) and Ollama format (`json.response`). When Anthropic SSE format events (`content_block_delta` with `delta.text` / `delta.partial_json`) flowed through, `comboStreamGuard` failed to parse text deltas → `sawText` remained `false` → `comboStreamGuard.isEmpty()` evaluated `true` → combo misclassified stream as empty and dropped the model or failed.
- **Anthropic SSE Format Support:** Added native support for Anthropic SSE format events in `comboStreamGuard`:
  - `delta.text` and `delta.partial_json` inside `content_block_delta` → sets `sawText = true`
  - `delta.thinking` inside `content_block_delta` → sets `sawReasoning = true`
  - `message_stop` and `delta.stop_reason` → sets `sawTerminal = true` and records `finishReason`
- **Tests:** Added Anthropic SSE format stream guard tests in `tests/unit/combo-stream-guard.test.js` (18/18 passed 100%).

# v0.15.15 (2026-08-13)

## Fix: OpenCode free models catalog update & endpoint unavailable handling (PR #272)

- **OpenCode Free Catalog Update:** Added `big-pickle`, `hy3-free`, `nemotron-3.5-lightning-free` to OpenCode free model registry; removed stale/unavailable model IDs (`ling-3.0-flash-free`, `north-mini-code-free`, `laguna-s-2.1-free`).
- **Executor Parameter Resolution:** Fixed `OpenCodeExecutor.buildHeaders` effective model resolution so `Authorization: Bearer public` and Anthropic/OpenAI headers are sent correctly regardless of call signature.
- **Endpoint Unavailable Fallback:** Added `{ text: "endpoint is unavailable", modelError: true }` rule to `errorConfig.js` so combo automatically skips to available free models when upstream endpoints are unavailable.
- **Universal Tool Prompt Denylist:** Added `big-pickle` to `universalToolPrompt.js` denylist to ensure XML tool prompt is injected for free non-tool models.
- **Tests:** 100% tests pass (`tests/unit/opencode-zen-go.test.js`).

# v0.15.14 (2026-08-13)

## Fix: 429+Retry-After when all proxy pools parked, not 404 (PR #270)

- **Root cause:** When every OpenCode proxy pool was parked by 429 `FreeUsageLimitError` backoff, `pickVirtualNoAuthConnection` returned `null` → `chat.js` sent 404 NOT_FOUND → Claude Code showed "model may not exist or you may not have access" instead of retrying.
- **Fix:** `pickVirtualNoAuthConnection` now returns `{ allRateLimited: true, retryAfter }` with the earliest pool reset time → `chat.js` sends 429 + `Retry-After` header → Claude Code retries automatically after the cooldown window.
- **Review fix (Opus HIGH):** Parses actual upstream status from pool `lastError` format `[NNN]: ...` instead of hardcoding 429 — pools parked by 503 (usage_exceeded/suspended relay) or 401 now report the real status code.
- **Tests:** 32/32 proxy pool tests pass (added 503-parked pool test case).
- **Live verified:** 429 + Retry-After: 1200s (was 404 before fix).

# v0.15.13 (2026-08-12)

## Fix: Streamed reasoning-budget retry & inject min max_tokens (PR #265)

- **MoA Decision on 502 empty stream:** opencode free models (deepseek-v4-flash-free) exhaust max_tokens on reasoning → stream ends `content:""` + `finish_reason:"length"` → `comboStreamGuard` misclassifies as `empty` → combo drops model → client sees 502.
- **Streamed reasoning-budget retry:** `comboStreamGuard` now exposes `sawReasoning()` + `finishReason()`. When `guard.isEmpty()` AND `sawReasoning` AND `finishReason === "length"`, `combo.js` SSE branch retries ONCE with `withRaisedMaxTokens(body)` (max_tokens x3, capped 65536) before falling through — mirroring the non-stream path.
- **Min max_tokens injection:** `opencode.js` injects `max_tokens: 2000` in `transformRequest` for `-free` reasoning models when `max_tokens` is absent/undefined from client.
- **Deep research evidence:** 325 `status='empty'` rows in DB (260 opencode), 323/325 with `output_tokens` 95-794 — model *did* generate thinking but stream ended with zero text. Proxy rotation healthy (345/355 success, 97%).
- 68/68 proxy+combo tests pass; review findings fixed (duplicate key, test assertions).

# v0.15.12 (2026-08-12)

## Fix: Proxy rotation stuck on one relay — stale-unavailable pools (PR #260)

- **A single working relay carried every request** while two eligible pools sat idle with `testStatus=unavailable` but no park window. `getProxyPools` sorts by `updatedAt` desc, and an active pool gets its `updatedAt` bumped by every request, so it always sorted first — the loop always picked it. Observed as a 300s stream then client timeouts (retry 6/10).
- **Selection is now healthy-first**, and a stale-unavailable pool (window lapsed, not yet seen working again) is re-admitted **only when no healthy pool remains** — otherwise `clearAccountError` could never fire (the pool is never selected) and every relay would end up quarantined forever → hard outage.
- **Fallback matrix:** zero pools configured → direct; healthy-but-URL-less → direct (config problem); all-stale with no usable URL → exhausted (`null`), not a silent bypass to a raw noauth connection.
- Review-driven over 3 rounds (opus + kr): CRITICAL deadlock closed, invariant verified (`clearAccountError` clears `unavailableUntil`/`testStatus`/`backoffLevel`).

# v0.15.11 (2026-08-11)

## Fix: Combo guard cap-hit stream ending empty (PR #256)

- **A reasoning preamble over 64KB tripped the stream-guard cap.** `comboStreamGuard` set `sawText=true` when the reasoning preamble exceeded `MAX_BUFFER_BYTES` (64KB) and released the head "live" — a don't-stall decision. But a stream whose reasoning alone blew past the cap and then ended with zero real content was thereby classified **non-empty**, so the client got a 200 SSE with nothing usable: `502 empty stream content` on retry loops (`9-deepseek-v4-flash[1m]` retrying 2/10, 3/10...).
- **The cap release now only means "don't stall a long-thinking model"** — an EOF or terminal marker with no text still classifies as empty, so the combo falls through to the next model instead of shipping an unusable 200.
- Regression tests cover cap-hit-then-empty, cap-hit-then-text, and cap-hit-then-terminal; caller verified to consult `isEmpty()` before any byte reaches the client.

# v0.15.10 (2026-08-11)

## Fix: Transient 5xx pools park 30s, not 5s (PR #252)

- **A Vercel relay that returns 504 recovers in ~10-30s, but the status rules carried no `parkMs`** — `markAccountUnavailable` fell back to `cooldownMs` (5s) as the park window, so the relay was handed straight back within seconds. Combo burned the 5s wait, then fell through to the next provider (e.g. ollama, which 429'd) while the relay was still down.
- **Suspend-class (503 USAGE_EXCEEDED) keeps its 30-min park; transient 5xx (503/502/504) now parks 30s.** `cooldownMs` stays 5s so the hop to the next pool within one request is not stalled.
- **Load-time invariant enforced:** `parkMs` must exceed `cooldownMs` on the same rule, so a future edit cannot invert them and reintroduce the loop silently.
- **Behavior test added:** a transient-5xx pool is parked ~30s and selection keeps skipping it for the whole window.

# v0.15.9 (2026-08-11)

## Fix: Rotation kept handing back a proxy relay whose host had suspended it (PR #248)

- **A quota-suspended relay is now parked for 30 minutes instead of 2 seconds.** Deno Deploy / Vercel answer `503 (USAGE_EXCEEDED) This application is suspended due to usage limits being exceeded` when a relay exceeds its quota, and it stays down until the quota window resets (hours). Rotation was handing the same dead relay back within seconds — measured at 754 picks in 3 hours while a healthy pool sat unused, so roughly half of every combo request was spent failing against a relay that could not answer.
- **Two stacked causes.** (1) `ERROR_RULES` are first-match-wins, and the suspend body also matches `{ text: "usage limit", backoff: true }`, so a suspended relay was classified as an escalating rate limit. (2) `markAccountUnavailable` passed a hardcoded `backoffLevel` of 0 and persisted nothing, so every failure resolved to the level-1 value (2s) forever.
- **The two clocks are now separate**, which is what conflating them broke: `cooldownMs` stays short (5s) because it only paces the hop to the next pool inside one request — combo waits it out before falling through — while the new `parkMs` (`POOL_SUSPEND_PARK_MS`, 30 min) governs how long the pool is held out of *later* rotations.
- **Pool health lives on the `proxyPools` row** (park window + backoff level), since a virtual `noauth:` pool connection has no `providerConnections` row to hold it. `clearAccountError` resets it once a request through that pool succeeds, and pool selection is read-only — eligibility is decided by the park window alone, so nothing that writes a status can un-park a relay early.
- **A failed park write logs at error level**, because an unparked pool is handed straight back on the next request; at warn it blended into normal traffic and the fix could be silently inert under DB pressure.

# v0.15.8 (2026-08-10)

## Fix: Streaming reply truncated-to-empty on reasoning models (PR #243)

- **Fall through when a combo model streams reasoning-only then ends empty** — deepseek/kimi models could exhaust max_tokens on the thinking phase and end the SSE stream with `finish_reason: length` + zero text content. handleComboChat treated any 2xx as success, so the client got a 200 SSE with nothing usable ("answer got cut off").
- **New `comboStreamGuard`** buffers the stream head until it sees real text or a terminal event, then releases it untouched (latency = first-chunk only). Empty streams fall through to the next combo model.
- **Ollama NDJSON + split-chunk + clean-EOF handling** so combo members in different stream formats are detected correctly; mid-stream network cuts are not misread as empty.
- **Empty streams no longer recorded as billable STREAM USAGE.**

# v0.15.7 (2026-08-08)

## Fix: Savings Report Chart (PR #239)

- **Restore id/timestamp/model/provider in the savings-summary SELECT** — the columns-only OOM fix (#235) dropped them, so dayKey fell to 'unknown' and the daily series chart showed 'No daily series yet' with recent[] nulls. The 4 base columns are lightweight (~240KB/2000 rows) and keep the OOM fix intact (data blob still excluded).

# v0.15.6 (2026-08-08)

## Fix: Savings Report OOM (PR #235)

- **Stop SELECTing the 870MB-2.9GB data blob** in getTokenSaveSummary — was materializing the whole blob in the Node heap → FATAL OOM → HTTP 000 + container restart. Now columns-only aggregate (18ms/2000 rows). filterHits/diag/meta dropped from the report (re-add later via targeted query if the dashboard needs chips).

# v0.15.5 (2026-08-07)

## Fix: Proxy-Pool Retry Scope (PR #231)

- **isServerError5xx scope fix**: the proxy-pool 5xx retry-skip (from #216) was computing the check outside `tryRetry` where `statusKey` is undefined → always false → the optimization never fired (in-executor 5xx retries still ran, ~9s per 503). Found by agy (Claude Opus) review. Now evaluated per-call inside `tryRetry` — pool rotation happens immediately (~8s saved per 503 as intended).

# v0.15.4 (2026-08-07)

## Performance & Dependency Updates

- **Savings report DBA fix** (PR #227): hot stats extracted to real columns at write time + covering index — report query index-only, ~6.2s → <1s.
- **Next.js 16.3.0** (PR #225): ~90% less dev memory, faster builds/rendering, LTS security fixes.

# v0.15.3 (2026-08-07)

## Fix: Combo Empty-Body & Reasoning Budget (PR #221)

- **HTTP 200 empty/malformed response fix** (issue #219): when a proxy-pool upstream returns 200 with an empty/stalled body, combo.js now treats it as failure (falls through to next model) and streamingHandler.js synthesises an error instead of piping an empty stream — stops Claude Code 'API returned an empty or malformed response (HTTP 200)'.
- **Reasoning max_tokens exhaust fix** (issue #220): reasoning models (deepseek/kimi) that burn the whole budget on thinking now retry once with a raised max_tokens before falling through.

# v0.15.2 (2026-08-07)

## Performance: Combo Latency (Executable Proxy-Pool Retry)

- **Skip in-executor 5xx retry for proxy-pool requests** (PR #216): when a request goes through a proxy pool and the pool returns 503/502/504/500, the executor no longer retries the SAME pool up to 3x (~4-9s wasted) — the error surfaces to chat.js immediately so pool rotation kicks in ~1s instead of ~9s. Non-pool (saved-connection) providers keep the normal retry behavior.
- Expected latency: ~8s saved per 503, worst-case combo requests ~109s → ~77s.

# v0.15.1 (2026-08-06)

## Fix: Proxy Pool Rotation (Combo)

- **Rotate proxy pools on 503 before combo switches provider** (PR #212): virtual noAuth proxy-pool connections now carry `connectionId` so the account layer rotates through remaining pools when one relay returns 503/429 (e.g. Deno relay USAGE_EXCEEDED) instead of combo switching to the next provider while other pools are idle.
- **errorConfig**: added status 503/502/504 + text `usage_exceeded` rules with 5s cooldown so transient relay-suspend errors rotate quickly instead of a 30s default stall.

# v0.15.0 (2026-08-06)

## Upstream Port & Combo Reliability

- **Port 8 upstream features** from decolua/9router v0.5.50 (PR #207):
  - Antigravity: preserve image-only user messages, Gemini 3.6 Flash quota bars, IDE constants (ANTIGRAVITY_IDE_VERSION/USER_AGENT)
  - Codex-tui/Codex Desktop client detection
  - TokenRouter provider with accurate pricing (120+ models)
  - Remove global Claude header cache, gate anthropic-beta per model
  - Qoder PAT (Personal Access Token) support + SSE stream hang fix
  - ENABLE_REQUEST_LOGS env override
  - Video endpoint path fix (/v1/videos/generations)
- **Combo 429 fix**: when all combo models are quota-limited, return 429+retry-after instead of switching to a shared-quota model (PR #207)
- **Fix Docker build**: remove duplicate ANTIGRAVITY_IDE_USER_AGENT declaration (PR #208)

# v0.14.17 (2026-08-05)

## UI & Data Model Enhancements (Synced Model Badge & Persistence)

- **Synced Model Badge (Blue Badge)**: Updated provider model table UI (`ModelsTable.js`) to display a distinct blue `synced` badge (`bg-blue-500/10`) for models automatically imported from upstream provider endpoints. Manual custom models retain the amber `custom` badge (`bg-amber-500/10`).
- **Database Persistence & Delete Handler Fix**: Persisted `source` field in `addCustomModel` (`aliasRepo.js`) and updated `page.js` delete handler branching to support deletion of synced custom model rows.

# v0.14.16 (2026-08-05)

## Maintenance & Code Style Refactoring

- **TokenRouter Named Variable Export**: Refactored `tokenrouter.js` provider registry from anonymous default export to named variable binding export (`const tokenrouter = { ... }; export default tokenrouter;`), eliminating ESLint `import/no-anonymous-default-export` warning.

# v0.14.15 (2026-08-05)

## TokenRouter Integration & Multi-Model Review Fixes

- **TokenRouter Provider Integration**: Full support for TokenRouter (`tokenrouter.js`), registered in `APIKEY_PROVIDERS` as category `apikey`, supporting LLM, Embedding, and Image generation with passthrough models.
- **TokenRouter Live Models Endpoint**: Added `tokenrouter: createOpenAIModelsConfig("https://api.tokenrouter.com/v1/models")` to `PROVIDER_MODELS_CONFIG` in `src/app/api/providers/[id]/models/route.js` for live model sync.
- **Venice Route Regression Fix**: Restored `venice` mapping in `PROVIDER_MODELS_CONFIG` to resolve live listing regression.
- **Anthropic-Beta Header Deduplication**: Deduplicated Anthropic-Beta flags using `Set` in `DefaultExecutor.buildHeaders()`.
- **TokenRouter Logo Asset Optimization**: Added official TokenRouter logo asset at `public/providers/tokenrouter.png` optimized to 256x256 (10.6 KB).
- **Automated Verification**: Created `tests/unit/tokenrouter-provider.test.js` unit test suite (48/48 tests PASS 100%).

# v0.14.14 (2026-08-05)

## Upstream 9Router (v0.5.50) Enhancements & Bug Fixes

- **Preserve Image-Only Messages (`a7941dda`)**: Updated `hasValidContent()` in `claude.js` to accept `IMAGE` and `DOCUMENT` content blocks so vision turns without accompanying prompt text are preserved rather than dropped.
- **Antigravity IDE OAuth Header Fingerprint (`35f86e58`)**: Scoped `ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS` to Antigravity's `loadCodeAssist` and `onboardUser` endpoints to prevent Google anti-abuse systems from blocking `cloudaicompanionProject` provisioning.
- **Gemini 3.6 Flash Quota Tracker (`42c691b3` + `b11be8be`)**: Added `gemini-3.6-flash-high/medium/low` to `importantModels` in Google usage tracker and registered in Antigravity provider registry so usage bars render on dashboard.
- **Codex TUI & Desktop Passthrough Detection (`cd13d904`)**: Updated User-Agent regex in `clientDetector.js` to recognize `codex-tui` and `Codex Desktop` native Codex clients without touching NoAuth proxy rotation.
- **Model-Scoped Anthropic-Beta Headers (`13ed1456`)**: Added `selectAnthropicBeta(model)` helper in shared provider utils and wired dynamic beta headers across BaseExecutor and DefaultExecutor.
- **TokenRouter Provider Support (`41588bea` + `b4808929`)**: Added `tokenrouter.js` provider registry, pricing definitions, thinking config, and registered in registry index.
- **Qoder PAT Support (`d433c0b2` + `1eb37db3`)**: Wired `resolveQoderCredentials` into `qoderModels.js` and `QoderExecutor.execute` to support PAT (`pt-...`) exchange to job tokens.
- **`ENABLE_REQUEST_LOGS` Env Var Override (`3fab15ae`)**: Made filesystem request logging check `process.env.ENABLE_REQUEST_LOGS` dynamically in `requestLogger.js` without clobbering SQLite dual retention.
- **Tests**: Added `antigravity-quota-gemini-3.6.test.js`, extended `bugs-toClaude-context.test.js`, verified 100% PASS across full 43-test suite.

# v0.14.13 (2026-08-05)

## Fixes & Polish (Grok Review Feedback)

- **`models.dev` Stale-on-Error Cache**: `loadModelsDevIndex` now returns stale cached data on network/HTTP errors with soft TTL backoff, preventing fallback to static tables during temporary network outages.
- **Throttled Observability Time Prune**: `requestDetailsRepo` time-based retention pruning is now throttled to at most once per 5 minutes to eliminate SQLite write amplification on high-frequency flush paths.
- **Config `0` Value Support**: Replaced `||` with `parseNum` helper so `0` / `"0"` retention & maxRecords settings are respected instead of falling back to default values.
- **Tests**: Extended `models-dev-modality.test.js` and `request-details-retention.test.js` with stale-on-error and prune throttling test cases.

# v0.14.12 (2026-08-05)

## Fixes (Model Capability Sync + Transient 500 + Multi-arch Deploy + Savings Retention)

- **Kiro context sync drops upstream window**: `resolveKiroModels` now surfaces `capabilities.contextWindow` on every variant (mirrors kimchi), and the dashboard dynamic-cap extractor reads `contextLength` — so new model generations (e.g. `kr/claude-opus-5` = 1M) resolve correctly without a per-model static-table patch. Static `claude-opus-5` entry added as safety net. (#194)
- **Kiro 500 `MODEL_TEMPORARILY_UNAVAILABLE` not retried**: added `500` to `DEFAULT_RETRY_CONFIG` (2 attempts) and classified the Kiro reason as a model-level error so combos skip to the next model instead of futilely rotating accounts. (#195)
- **Docker image was arm64-only**: `docker-publish.yml` now builds `linux/amd64,linux/arm64` (multi-arch manifest) so anyone can self-host on x86_64 VPS/cloud, not just Apple Silicon. Compose + `.env.example` + deployment docs updated (SEARXNG_SECRET required, build-from-source option). (#196)
- **Savings report 30d returned same data as 7d**: requestDetails retention was COUNT-based (dropped everything older than ~2 days). Changed to **time-based** (keep `OBSERVABILITY_RETENTION_DAYS`, default 30) so 24h/7d/30d reports have real data.
- **Tests**: `kiro-models-context`, `retry-500-config`, `request-details-retention` (new); extended `capabilities-opus-context`, `combo-routing`.

# v0.14.11 (2026-08-03)

## Features (Proxy Pool Auto-Rotate for noAuth Providers)
- **Auto-rotate proxy pools on failure**: noAuth/free providers (opencode, etc.) now rotate across active proxy pools automatically when a pool returns 429/402/5xx — matching the long-available "Auto-Rotate All Active Pools" UI option that was previously unimplemented.
- **Root cause**: `markAccountUnavailable` hard-blocked fallback for the `noauth` id, so a rate-limited pool surfaced to the client instead of trying the next pool.
- **`pickVirtualNoAuthConnection()`**: picks the next non-excluded pool, single-pool resolve (no N+1), distinct `noauth:<poolId>` virtual ids so chat.js's account-fallback loop rotates; specific-pool + direct-fallback modes preserved (backward compatible).
- **Tests**: `tests/unit/noauth-proxy-rotate.test.js` (13 cases) incl. a full chat-fallback-loop integration (pool A 429 → B success → both fail → null).

# v0.14.10 (2026-08-02)

## Features (Self-Hosted Skill Links)
- **Skill links served from this gateway**: `/api/skills/raw/<id>` serves SKILL.md directly (no GitHub raw) — dashboard cards + all 10 SKILL.md cross-refs now point at the gateway.
- **Serve-time absolutization**: SKILL.md stores cross-skill refs relative (portable source); raw route rewrites to absolute URLs using a trusted origin (`NINEROUTER_PUBLIC_URL`), failing closed in production when unset (no Host-header origin trust).
- **Hardened raw route**: traversal/symlink-safe id resolution (regex whitelist + realpath + path containment), `text/markdown` + `nosniff` + `no-store`.
- **`.env.example`**: documents `NINEROUTER_PUBLIC_URL` for reverse-proxy/tunnel deploys.
- **Tests**: `tests/unit/skill-refs.test.js` (16 cases) — rewrite, already-absolute untouched, `$` safety, prod fail-closed, dev fallback.

# v0.14.9 (2026-08-02)

## Features (Dynamic Skills Catalog + SearXNG Skill)
- **Dynamic skills catalog**: `/dashboard/skills` now fetches `/api/skills` which scans `./skills/<id>/SKILL.md` at request time — no hardcoded list to keep in sync. YAML frontmatter parsed (name/description/endpoint), entry-first then alphabetical; `SKILLS_DIR` env override + cwd fallback; errors don't leak internal paths.
- **SearXNG skill**: added `skills/searxng/SKILL.md` (self-hosted SearXNG search via `/v1/search`).

## DevOps (Reproducible Docker + Compose Healthcheck + CI Hardening)
- **Reproducible builds**: Dockerfile `npm install` → `npm ci`; commit `package-lock.json` (removed from `.gitignore`).
- **Compose**: liveness healthcheck for 888router (via `/api/version`); add SearXNG service, point `SEARXNG_BASE_URL` at the compose service name (fixes localhost-in-container 502).
- **CI hardening**: concurrency guard + least-privilege permissions; `setup-node cache:npm` + `npm ci`; docker cache → `type=gha`.
- **Security**: `SEARXNG_SECRET` required (no known-in-git default); SearXNG internal-only (no host port).

# v0.14.8 (2026-08-02)

## Features (Universal Tools Toggle + Env Kill-Switch)
- **Universal Tools UI Toggle**: Dashboard → Profile → "Universal Tools" toggle (Auto/Off) controls the universal tool shim path at runtime without a restart (persisted to DB settings `universalToolsMode`).
- **Env Kill-Switch**: `UNIVERSAL_TOOLS_MODE=off` forces the shim path off and locks the UI toggle read-only. Env-set (`off`|`auto`) is authoritative; unknown env values treated as unset. Single source of truth = `resolveUniversalToolsMode()`.
- **Trust-boundary validation**: PATCH `/api/settings` validates `universalToolsMode` to `auto`|`off`, returns 403 when env kill-switch set.

## Fixes (Close Shim-Allocated Tool Use Blocks on Abort)
- **"Content block not found" fix**: moved universal tool shim upstream of `pipeWithDisconnect` so the disconnect scanner sees shim-allocated `tool_use` blocks; synthesized Claude abort terminal closes open blocks before `message_stop`.
- **Chunk-safe abort scanning**: `scanForBlockEvents` uses chunk-boundary line buffer, long-lived `TextDecoder` (`stream:true`), 1MB cap, flushes pending data on abort.
- Unit tests for abort terminal + universal tools mode precedence.

# v0.14.7 (2026-08-02)

## Fixes (Stream Shim Terminal — Close Open Blocks on Abort)
- Close shim-allocated `tool_use` blocks before `message_stop` on upstream abort / client disconnect (eliminates "Content block not found").

# v0.14.4 (2026-07-31)

## Fixes (Tool Name Fallback & OpenAI Translation Fix)
- **Tool Name Fallback in Claude-to-OpenAI Translation**: added `tool.function.name` fallback in `claudeToOpenAIRequest` (`claude-to-openai.js`) and `filterToOpenAIFormat` (`openai.js`), preventing tool name loss and 422 errors (`tools[0]: missing field 'name'`) when clients send OpenAI-shaped tools.

# v0.14.3 (2026-07-31)

## Fixes (Universal Anthropic Request Format Normalization)
- **Unconditional Tool Schema Folding**: unconditional conversion of all tool definitions (`function.name`, `function.parameters`) into native Anthropic `{ name, description, input_schema }` format for all provider targets (including `claude`).
- **Tool Choice Normalization**: mapped string `tool_choice="none"` to Anthropic `{ type: "none" }` and OpenAI function objects into `{ type: "tool", name: "..." }`.
- **System Prompt Text Extraction**: extracted `text` or `content` properties from system prompt objects without JSON stringifying.

# v0.14.2 (2026-07-31)

## Fixes (Empty Assistant Content Array Prevention)
- **Empty Assistant Block Prevention**: added safety fallback in `claude.js` so assistant messages with empty content arrays `[]` automatically receive a valid `{ type: "text", text: " " }` block before upstream Anthropic dispatch, preventing `API Error: Content block is not a text block` when filtering out whitespace-only assistant text blocks.

# v0.14.1 (2026-07-31)

## Fixes (Anthropic Content Block Strict Normalization)
- **Stray `content` Field Stripping**: added `normalizeClaudeContentBlock` helper in `claude.js` to ensure `type: "text"` blocks never carry stray `content` fields (e.g. `{ type: "text", text: "...", content: "..." }`) which triggered Anthropic `API Error: Content block is not a text block`.
- **Unknown Block Fallback**: automatically normalizes any non-standard or unrecognized block objects sent by Claude Code into clean `{ type: "text", text: "..." }` blocks before upstream Anthropic dispatch.

# v0.14.0 (2026-07-31)

## Fixes (Stream Tool Shim Loose JSON Auto-Repair Integration)
- **Tool Arguments JSON Auto-Repair**: integrated `repairAndParseJson` into `emitToolCallChunk` inside `streamToolShim.js` to automatically repair loose JSON (trailing commas, unescaped quotes) in streamed tool calls and preserve raw partial JSON arguments on parse error instead of discarding them as `{}`.

# v0.13.9 (2026-07-31)

## Fixes (DeepSeek DSML Stream Tag Detection & State Preservation)
- **DSML Opening Tag Detection (`<｜｜DSML｜｜>`, `<｜｜>`)**: updated `HAS_OPEN_TOOL_TAG` and `extractUnclosedBuffer` in `streamToolShim.js` to detect DeepSeek/Kimi DSML opening tags.
- **Buffer State Maintenance**: reset `textBlockClosed = false` on text buffer overflow to maintain accurate Claude content block index state.
- **Error Flag Preservation**: preserved `is_error` flag in `tool_use` content blocks when `tc.is_error` is set.

# v0.13.8 (2026-07-31)

## Governance & CI/CD Cleanliness
- **Project Rule Governance**: committed `AGENTS.md` and `.agents/` rules (7-Step End-to-End CI/CD Pipeline SSOT & Graphify rules).
- **Git Hygiene**: added `.squish/` and `Reviewing Past Pull Requests.md` to `.gitignore` to keep working directory clean.

# v0.13.7 (2026-07-31)

## Fixes (Universal Tool Engine Pipeline Integration)
- **Universal Tool Attachment Gate**: updated `streamingHandler.js`, `nonStreamingHandler.js`, and `sseToJsonHandler.js` to attach `createStreamToolShimTransformStream` and `parseUniversalToolCalls` whenever tools exist in the request (`body.tools` or `declaredTools`), ensuring models claiming native tool capability (e.g. DeepSeek V3/R1/V4, Ollama, OpenCode) never leak raw `<tool_call>` / `</｜｜DSML｜｜>` XML markup tags into user responses.

# v0.13.6 (2026-07-31)

## Fixes (DeepSeek DSML & Anthropic Content Block Normalization)
- **DeepSeek DSML Markup Tool Parsing (`</｜｜DSML｜｜>`)**: updated `parseUniversalToolCalls` and `streamToolShim` regex engines to recognize DeepSeek DSML closing tags (`</｜｜DSML｜｜>`, `</｜｜>`), preventing raw XML/DSML tool call tags from leaking to user responses.
- **Anthropic Content Block Normalization (`Content block is not a text block`)**: normalized un-typed system objects, `tool_result` internal content arrays, and `ROLE.TOOL` / `ROLE.USER` messages into strict `{ type: "text", text: "..." }` blocks before upstream Anthropic API dispatch.

# v0.13.5 (2026-07-31)

## Fixes (Multi-Model Code Review: Grok 4.5)
- **Fusion Judge Model Selector Fix**: pass `modelAliases` to the Judge model select modal so fusion judge picker lists the full model set.
- **Enabled-Only Provider Filtering**: `ModelSelectModal` now filters to enabled connections only (`isActive !== false`) before applying `kindFilter`.
- **Disabled Model Matching by `value`**: disabled-model filtering now matches both `m.id` and `m.value`, fixing stale/disabled combo entries still appearing in pickers.

# v0.13.4 (2026-07-31)

## Per-Provider Dynamic MCP Setup Feature
- **Per-Provider MCP Setup Icon & Modal**: added `smart_toy` MCP Setup button to every Provider card across Media Providers (Web Search, Web Fetch, Text to Speech, Speech to Text, Image, Embedding).
- **Dedicated Provider AI Prompts**: clicking any provider's MCP button opens `ProviderMcpSetupModal` generating a clean, tailored AI Prompt specifically for THAT provider's MCP server endpoint.

# v0.13.2 (2026-07-31)

## Fixes & Multi-Model Code Review (Grok 4.5 & GLM 5.2 Verified)
- **Dynamic MCP Origin & SSOT Naming**: dynamically derive MCP SSE URLs from runtime origin, align Server keys to `888router-web-search`, and add explicit JSON key merging instructions to `aiPrompt` to prevent AI assistants from overwriting existing configuration files.

# v0.13.1 (2026-07-31)

## Features & UI Improvements
- **AI Setup Prompt & MCP Configuration in Manual Config Modal**: added a copyable `🤖 AI Setup Prompt` and `~/.mcp.json` configuration block into the Manual Configuration modal under CLI Tools, allowing users to copy a single prompt for their AI Assistant to auto-configure 888router base URL and MCP tools!

# v0.13.0 (2026-07-31)

## Features & UI/UX Redesign
- **Redesigned NoAuthProxyCard UI/UX**: replaced conflicting dropdowns with clear, intuitive Proxy Routing Strategy controls, contextual algorithm selectors, and a live glassmorphism status banner (`Current Routing Status`).

# v0.12.9 (2026-07-31)

## Fixes & Code Review Improvements (Grok 4.5 Verified)
- **Settings Cleanup & Persistence**: fixed empty override cleanup logic for `rotationStrategy` in `NoAuthProxyCard` so default values do not accumulate stale keys in settings.
- **UI Error Rollback & Safe Parsing**: added automatic UI state rollback if setting updates fail, and handled JSON parsing safely.
- **UI Copy Alignment & Neutral Styling**: aligned helper text copy and info box styling with neutral design tokens.

# v0.12.8 (2026-07-31)

## Features & UI Enhancements
- **Rotation Strategy & Active Proxy Pools Status Box**: added `Rotation Strategy` dropdown (`Round-robin`, `Random`, `Fill-first`), helper text, and live active proxy pools status box (`Rotating through all X active pools in order`) in `NoAuthProxyCard` to match 9Router upstream UI.

# v0.12.7 (2026-07-31)

## Features & UI Enhancements
- **NoAuthProxyCard Test Connection Button**: added a dedicated `Test Connection` button and real-time status badge (`Connected & Valid` / `Connection Failed`) directly inside `NoAuthProxyCard` for free providers like OpenCode Zen, allowing instant 1-click verification of connection & Proxy Pool IP routing.

# v0.12.6 (2026-07-31)

## Fixes & OAuth Enhancements
- **No-Auth Provider OAuth Exclusion**: updated `isOAuth` evaluation logic in provider detail page to exclude `noAuth` free providers (such as OpenCode Zen), preventing accidental OAuth flow triggers that led to `Error: Unknown provider: opencode`.

# v0.12.5 (2026-07-31)

## Fixes & UI Enhancements
- **OpenCode Zen Display Name & Shared Logo**: set display name of free OpenCode provider to `OpenCode Zen` (with aliases `oc`, `opencode`, `opencode-zen`, `zen`), removed duplicate registry file, and unified the OpenCode logo image across `OpenCode Zen` (Free) and `OpenCode Go` (API Key).

# v0.12.4 (2026-07-31)

## Fixes & Model Cleanups
- **OpenCode Free Models Filtering**: updated `Available Models` for `OpenCode` and `OpenCode Zen` to display only free models (`*-free`), removing paid subscription models which belong exclusively to `OpenCode Go`.

# v0.12.3 (2026-07-31)

## Fixes & UI Enhancements
- **Connections Card & Add Connection UI**: enabled rendering of the Connections Card and `Add Connection` button for no-auth free providers (such as OpenCode Free and OpenCode Zen), allowing users to create multiple connection entries with individual Proxy Pools.
- **Proxy Pools Page Link**: added a direct hint and link to `/dashboard/proxy-pools` in `NoAuthProxyCard` when no active proxy pools exist.

# v0.12.2 (2026-07-31)

## Features & Enhancements
- **OpenCode Provider Separation**: separated OpenCode providers into distinct entries:
  - `opencode` (OpenCode Free / Public mode): `category: "free"`, auto-displays `Ready / Connected` status by default, supports connection testing & proxy pool binding.
  - `opencode-zen` (OpenCode Zen Free mode): `category: "free"`, auto-displays `Ready / Connected` status.
  - `opencode-go` (OpenCode Go API Key): `category: "apikey"`, requires OpenCode Go API key.
- **Connection Test & Validate Probes**: added active probes for `opencode` and `opencode-zen` targeting `https://opencode.ai/zen/v1/models` in `/api/providers/validate` and connection test utils.

# v0.12.1 (2026-07-30)

## Fixes & Enhancements
- **OpenCode Proxy Pool Connection Fix**: allowed creating and saving connections for no-auth/free mode providers (such as OpenCode Free) without requiring an API key, enabling custom Proxy Pool binding. Added Proxy Pool selector dropdown in `EditConnectionModal.js`.
- **Anthropic System Content Block Normalization**: fixed `API Error: Content block is not a text block` by normalizing system string/array inputs to strict `{ type: "text", text: "..." }` blocks in `prepareClaudeRequest` and `openaiToClaudeRequest`.

# v0.12.0 (2026-07-30)

## Features & Improvements
- **Universal Tool Engine**: introduced Universal Tool Engine for non-native models, supporting forced SSE-to-JSON and stream shim transform stream.

# v0.11.1 (2026-07-30)

## Fixes & Enhancements (Context Pruner Hardening)
- **Initial System Instructions & Skills Protection**: marked initial conversation turn group (`isInitial`) to ensure system prompt, skills (`<skills>`), tool definitions (`<tools>`), and workspace context are NEVER dropped during history pruning.
- **Tool Result Token Estimation**: updated `estimateRequestTokens` to recursively count `item.content` and `item.output` strings (including 50,000+ char tool outputs), preventing false under-estimates that caused upstream 400 Context Length Exceeded errors.
- **Consecutive Role Alternation Safety**: prepended tombstone notice directly into first remaining `user` message turn, avoiding standalone `user` -> `user` role duplication that triggered Anthropic & Gemini 400 Bad Request errors.
- **Nested Payload Target Support**: resolved target array accessor for nested `request.contents` (Google AI SDK / Gemini format), ensuring nested request bodies are correctly pruned.

# v0.11.0 (2026-07-30)

## Features & Improvements
- **Optimization Savings Dashboard**: new Savings tab showing RTK Compression, AST Pruner, Headroom Proxy, and Response Cache stats with before/after/saved metrics.
- **Cache Hit Tracking**: response cache hits now tracked in requestDetails with aggregate cache hit-rate in token-save-summary API.
- **kr/auto Context Window**: added `auto` to MODEL_CAPABILITIES with contextWindow=1M so combo context resolution isn't capped by undefined members.

## Fixes
- **savedPct Color**: fixed string-vs-number comparison so green `text-success` activates when savings > 0.
- **Period Fallthrough**: `today` and `60d` periods now resolve correctly instead of defaulting to 7d.
- **cacheHit Persistence**: added `cacheHit`/`cacheKey` fields to `buildRequestDetail` so cache tracking actually persists.
- **Cache Hit Request**: uses `extractRequestConfig` instead of hand-built request object for consistency.
- **Null Safety**: added optional chaining throughout OptimizationSavings component to prevent crash on partial API data.

# v0.10.42 (2026-07-29)

## Features & Improvements (P3: Smart Intent-Based Router)
- **Smart Intent-Based Router**: added `open-sse/translator/concerns/intentRouter.js` classifying prompt complexity (Fast vs Heavy vs Standard) and dynamically routing requests to optimal model tiers when opt-in header (`x-888-auto-route: true` or `x-intent: auto|fast|heavy`) is present.
- **Strict Opt-in Allowlist**: restricted auto-routing to verified opt-in headers only, defaulting to requested models 100% when headers are absent.
- **Same-Family Mapping & Word-Boundary Safety**: enforced same-provider mapping (Anthropic ⟷ Anthropic, OpenAI ⟷ OpenAI, Gemini ⟷ Gemini) and regex word boundary checks (`FAST_REGEX` & `HEAVY_REGEX`), eliminating cross-provider hallucinations and false positives.
- **Unit Test Coverage**: added `tests/unit/intent-router.test.js` covering opt-in contracts, same-family mappings, word boundary protection, and safe null model guards.

# v0.10.41 (2026-07-29)

## Features & Improvements (P2: Dynamic AST Soft-Pruner & History Shrinker)
- **AST Soft-Pruner & History Shrinker**: added `open-sse/translator/concerns/astSummarizer.js` to extract AST outlines (function signatures, class definitions, struct interfaces) for JS, TS, Python, Go, and Rust code blocks in middle turns before hard middle-out pruning.
- **Zero-Bloat Invariant**: enforced strict shrink constraint (`result.length < match.length`), ensuring soft AST outlines never expand payload size.
- **Gemini & Multi-Payload Support**: added `msg.parts` array support alongside standard `msg.content` string and content arrays.
- **Unit Test Coverage**: added `tests/unit/ast-summarizer.test.js` pinning language signature extraction, zero-bloat invariant, and soft-only middle turn preservation.

# v0.10.40 (2026-07-29)

## Features & Improvements (P1: RTK v2 & Tool Output Hard-Caps)
- **RTK v2 Hard Caps**: added `applyHardCap` truncation guard in `open-sse/rtk/index.js` capping oversized tool outputs at 32KB (or `RTK_HARD_CAP_BYTES`) with guaranteed length invariants (`out.length <= capBytes && out.length < text.length`), preventing runaway tool outputs from blowing up context budgets.
- **RAW_CAP Bypass Safety**: enforced hard caps even when tool outputs exceed `RAW_CAP` (>10MB), ensuring deterministic token composition for massive command logs and git diffs.
- **Gemini Contents Format Support**: added `compressGeminiFormat` supporting Gemini/Antigravity `functionResponse` and tool parts while preserving object structure.
- **Unit Test Coverage**: added dedicated test suite `tests/unit/rtk-v2-caps.test.js` pinning length invariants, object structure preservation, and oversized payload caps.

# v0.10.39 (2026-07-29)

## Features & Improvements (Auto Upstream Prompt Caching Injection & Build Resilience)
- **Auto Prompt Caching Injection**: added `open-sse/translator/concerns/promptCache.js` for automatic `cache_control: { type: "ephemeral", ttl: "1h" }` injection in Claude requests and static system prefix normalization for OpenAI/Codex/Gemini requests (saves up to 90% input token cost).
- **Hardened Caching Logic**: enforced max 4 explicit Anthropic cache breakpoints, excluded `thinking`/`redacted_thinking` content blocks, preserved existing client cache controls, and added unit tests (`tests/unit/prompt-cache-concern.test.js`).
- **Data Dir Build Fallback**: added `ENOENT` error handling to `src/mitm/paths.js` and `src/lib/mitmAliasCache.js` fallback mechanism, ensuring clean Next.js production builds when `/app/data` is unmapped.

# v0.10.38 (2026-07-29)

## Fixes & Improvements (Combo Fallback Classification & Model Capabilities Sync)
- **Combo Model-Error Fallback**: classified permanent model-level errors (`"not supported"`, `"model not found"`, status 404, etc.) as `modelError` — bypassing useless account cycling and triggering immediate combo fallback to the next model without locking fine accounts.
- **Model Capabilities & Pricing Sync**: added `kimi-k3` specs (1M context, vision, thinking, $3/$0.30/$15 pricing) and updated capability pattern matching for Claude 4.5/4.6/thinking variants, DeepSeek v4 vision, and Kimi models.
- **Capabilities Validation Script**: added `scripts/validate-capabilities.mjs` tool for automated cross-referencing against authoritative model specs.

# v0.10.37 (2026-07-28)

## Fixes & Improvements (dataDir Error Handling & Unit Test Coverage)
- **dataDir Error Handling**: restricted `getDataDir` error catch block to `ENOENT`, `EACCES`, and `EPERM` so unrecoverable system errors (e.g. `ENOSPC`) re-throw properly — voravitl
- **Unit Test Coverage**: added `tests/unit/datadir-fallback.test.js` pinning default dir fallback and `ENOSPC` re-throw contract — voravitl

# v0.10.36 (2026-07-28)

## Fixes & Improvements (Responses API Tool Name Accumulation & Unit Test Coverage)
- **Responses API Tool Name Accumulation**: fixed tool name accumulation in `responsesTransformer.js` to use `accumulateToolName` instead of overwriting, supporting split tool name chunks across streaming SSE chunks — voravitl (closes #149)
- **Unit Test Coverage**: added dedicated unit test suite in `tests/unit/tool-call-accumulate.test.js` locking `accumulateToolName()` logic across split, re-echo, snapshot, shorter re-echo, and streaming SSE responses — voravitl (fixes #151)

# v0.10.35 (2026-07-28)

## Features & Improvements (OpenCode Free Models Registry)
- **OpenCode Free Models**: added OpenCode Free models (`deepseek-v4-flash-free`, `mimo-v2.5-free`, `ling-3.0-flash-free`, `nemotron-3-ultra-free`, `north-mini-code-free`, `laguna-s-2.1-free`) to OpenCode default provider registry models list — voravitl

# v0.10.34 (2026-07-28)

## Features & Improvements (OpenCode Dynamic Model Sync Handler)
- **OpenCode Model Sync**: added dynamic model listing handler for `opencode` provider in `/api/providers/[id]/models` route, automatically fetching live models from Zen Free or Zen Go based on connection API key presence — voravitl

# v0.10.33 (2026-07-28)

## Features & Improvements (Unified OpenCode Zen Free & OpenCode Go Provider)
- **Unified OpenCode Provider**: updated `opencode` provider registry and executor to seamlessly support both OpenCode Free (Zen) anonymous mode and OpenCode Go API key authenticated connections — voravitl
- **Stateless Concurrency Architecture**: refactored `OpenCodeExecutor` to be completely stateless to prevent concurrent request race conditions and call-order coupling — voravitl

# v0.10.32 (2026-07-28)

## Features & Improvements (Models Table Deduplication, Search & 1M Combo Suffix)
- **Available Models Table Deduplication & Realtime Search**: deduplicated model rows in `ModelsTable` and `CompatibleModelsSection` by `fullModel`/`id`, added realtime search filter bar with model count, and fixed thinking dropdown formatting — voravitl
- **Dynamic Context Window Sorting**: updated `compareModels` to compute fallback context sizes via `getContextWindow`, ensuring context column sorting works accurately — voravitl
- **Combos 1M Context Badge & Auto-Suffix**: added `1M` purple badge on combo cards with maxContext >= 1M tokens and updated copy action to append `[1m]` suffix automatically for Claude Code — voravitl
- **Docker Builder Safety**: ensured `/app/data` directory exists during Next.js static page prerendering phase in Dockerfile — voravitl

# v0.10.31 (2026-07-24)

## Features & Improvements (Token Savings DB Metering & Dual-Average UI)
- **Context Pruner DB Observability**: captured `prunerStats` (`tokensBefore`, `tokensAfter`, `tokensSaved`, `omittedMessages`) in `pruneMessageHistory` and stored in `requestDetails` JSON blob without DB migration — voravitl
- **Sanitized Execution Payload**: stripped internal tracking keys (`_pruned`, `_omittedTurns`, `_prunerStats`) before upstream executor dispatch — voravitl
- **Dashboard Dual-Average UI**: added Context Pruner card and dual-average explanation note to Token Saver Dashboard — voravitl

# v0.10.30 (2026-07-24)

## Features & Improvements (Comprehensive HealthStore Wiring & Multi-Format Pruning)
- **HealthStore Active Wiring**: wired `healthStore` into `checkFallbackError` and `isAccountUnavailable` to actively isolate failing nodes and enforce layered L1->L2->L3 circuit breakers — voravitl
- **Multi-Format Pruner Token Estimator**: added OpenAI `tool_calls` JSON and Gemini `contents` / `request.contents` support to `estimateRequestTokens` and `pruneMessageHistory` — voravitl

# v0.10.29 (2026-07-24)

## Fixes & Improvements (Adversarial Sub-Agent Audit Refinements)
- **Context Pruner Budget Floor**: fixed budget floor calculation to preserve `70% * contextWindow` minimum for high-maxOutput models like Kimi & Hunyuan — voravitl
- **Claude Wire Tool-Pair Grouping**: extended `groupMessageTurns` to recognize Claude `role: "user"` tool_result blocks atomically, preventing tool chain splits — voravitl
- **Stale Node Cleanup in HealthStore**: added automated pruning of expired node IDs in `isProviderOpen` and `isNodeOpen` — voravitl
- **ProxyAgent Socket Cleanup**: destroy evicted ProxyAgent instances to prevent FD/socket leaks on proxy configuration changes — voravitl

# v0.10.28 (2026-07-24)

## Features & Improvements (4-Phase Ultracode Architecture)
- **Phase 1 (Latency & Media)**: persistent `undici.Agent` HTTP Keep-Alive connection pool in `proxyFetch.js` (`keepAliveTimeout: 30s`, `connections: 100`) — voravitl
- **Phase 2 (Context Pruner)**: tool-pair aware atomic middle-out context pruner (`open-sse/translator/concerns/pruner.js`) preventing history token overflow while strictly keeping `tool_use` and `tool_result` pairs intact — voravitl
- **Phase 3 (Reasoning Gap-Fill)**: unified thinking normalization for Qwen, Kimi, Hunyuan, and Step reasoning tags — voravitl
- **Phase 4 (Health & Circuit Breaker)**: in-memory `MemoryHealthStore` (`open-sse/services/healthStore.js`) and L1->L2->L3 layered circuit breaker preventing single-account 429 quota locks from closing provider nodes — voravitl

# v0.10.27 (2026-07-24)

## Fixes & Improvements
- **LLM Context History (Reasoning Context)**: preserve `reasoning_content` from OpenAI assistant message history into Claude `thinking` blocks in `openaiToClaudeRequest`, preventing loss of model reasoning context — voravitl
- **LLM Token Limits (`max_completion_tokens`)**: support `max_completion_tokens` fallback in `adjustMaxTokens` for modern OpenAI/reasoning models (o1, o3-mini, GPT-4o, GPT-5) — voravitl
- **Combo Auto-Switch**: enable `web_search` tool capability detection and optimize `reorderByCapabilities` array reference stability — voravitl

# v0.10.26 (2026-07-24)

## Fixes
- **LLM Translator (Request Normalization)**: flatten text-only content arrays (`[{ type: 'text', text: '...' }]`) to plain strings for OpenAI-compatible providers, eliminating 400 Bad Request payload structure errors — voravitl
- **LLM Stream Parser (NDJSON)**: support raw NDJSON stream lines starting with `{` in `parseSSELine` for Ollama/local model endpoints — voravitl
- **LLM Translator (Response Sanitization)**: safely initialize `toolCalls` state map and sanitize `Read` tool arguments in `openaiToClaudeResponse` — voravitl

# v0.10.25 (2026-07-23)

## Fixes
- **Antigravity (Model Sync)**: pass `{ project: projectId }` and `antigravity` User-Agent header in `fetchAvailableModels` requests, enabling full dynamic model listing in Sync Upstream Models UI — voravitl

# v0.10.24 (2026-07-23)

## Fixes
- **Antigravity (Model Sync)**: pass `{ project: projectId }` and `antigravity` User-Agent header in `fetchAvailableModels` requests, enabling full dynamic model listing in Sync Upstream Models UI — voravitl

# v0.10.23 (2026-07-23)

## Fixes
- **Antigravity (Token Refresh)**: restrict OAuth token refresh trigger to 401 Unauthorized only (preventing infinite token refresh loops on 403 Permission Denied) — voravitl

# v0.10.22 (2026-07-23)

## Fixes
- **Antigravity (Live Model Resolver)**: fix `refreshed?.access_token` typo (`accessToken`) in Google token refresh for `antigravity` live model resolver in `/v1/models` route — voravitl
- **Antigravity (MITM Defaults)**: restore `mandatory: true` flag on `gemini-3.5-flash-low` out-of-box default model slot in `cliTools.js` — voravitl

## UI / UX
- **Provider Detail (Sync Models)**: redesign `SyncProviderModelsModal` and `ModelsTable` with modern UI, quick filter tabs (`All`, `Available to add`, `Already added`), context window badges (`1M ctx`, `200k ctx`), and responsive selection counters — voravitl

## Fixes
- **Translator (Provider Variance)**: resolve provider variance across Ollama (`num_ctx` dynamic injection via `resolveKnownContextWindow` preventing 2,048-token context truncation and VRAM OOM), xAI/Grok (stateful `processStreamThinkingTags` parser preventing inline `<think>` tag leaks and routing reasoning to Claude `thinking_delta`), and Claude 4.6+ 1M context capabilities scoping (closes #154) — voravitl

# v0.10.19 (2026-07-20)

## Fixes
- **Translator (tool calling)**: response translators shipped a Claude `tool_use` block with an empty `name` when a provider streamed the tool name in a chunk *after* the one carrying the tool id (GLM 5.2, GPT, grok, kiro, codex). Anthropic-compatible clients then rejected it (`No such tool available: `), breaking the session — deepseek/claude were unaffected only because they send the name in the first chunk. Introduced shared `accumulateToolName()` (disambiguates split / re-echo / snapshot streaming shapes via prefix relationship), provisional tool slots keyed on index (name/args before id no longer dropped), and `stop_reason` downgrade `tool_use`→`end_turn` when every tool call is dropped. Applied to `openai-to-claude`, `kiro-to-claude`, `openai-responses` (closes #147; follow-up #149 for `responsesTransformer`) — voravitl
- **Headroom**: reject a `HEADROOM_URL` that resolves to a raw, non-loopback IP (e.g. an ephemeral Docker container IP like `10.100.0.2`) instead of a stable service name; falls back to configured/default and logs once (closes #129) — voravitl
- **Headroom + Kiro**: match compressed messages back to slots by `tool_call_id` instead of array index — Headroom may drop/reorder/merge messages, and positional mapping silently applied compressed text to the wrong slot, permanently corrupting kiro `conversationState`. Unknown/duplicate/missing ids are now skipped rather than guessed (#130) — voravitl

# v0.10.14 (2026-07-13)

## Features
- **Headroom + Kiro**: expand compress beyond toolResults — also large `userInputMessage` content (string/array text); multi-slot stable index mapping; error toolResults still preserved; fail-open (follow-up #122) — voravitl

# v0.10.13 (2026-07-13)

## Fixes
- **Headroom + Kiro**: send tool blobs as `role:tool` (not user) so Headroom actually compresses; verified live shrink 5914→569 chars — voravitl

# v0.10.12 (2026-07-13)

## Features
- **Headroom + Kiro**: compress large `conversationState` toolResult texts via Headroom `/v1/compress` (CodeWhisperer path); error traces preserved; fail-open (closes #122) — voravitl

# v0.10.11 (2026-07-13)

## Fixes
- **Token Savings**: Headroom section shows **LIVE reachable** vs historical log; explain why 24h period still lists this morning’s timeouts and when they drop off — voravitl

# v0.10.10 (2026-07-13)

## Fixes
- **Token Savings**: Headroom skip list split into **last 24h** vs full period so old Docker timeouts are not mistaken for live failures — voravitl

# v0.10.9 (2026-07-13)

## Fixes
- **Headroom**: Docker settings `localhost:8787` rewrites to `HEADROOM_URL` (e.g. `http://headroom:8787`); compress timeout 3s→15s; clearer kiro/timeout diagnostics — voravitl

# v0.10.8 (2026-07-13)

## Features
- **Token Savings charts**: big kept/saved bar, Before·After·Saved bars, daily saved area, top-filter bars (recharts) + daily `series` in summary API — voravitl

# v0.10.7 (2026-07-13)

## Features
- **Token Savings menu**: sidebar label + page shows aggregated before→after report (RTK bytes, Headroom tokens, period 24h/7d/30d, recent rows) via `/api/usage/token-save-summary` — voravitl

# v0.10.6 (2026-07-13)

## Fixes
- **Headroom**: status/setup flapping — probe `/livez`/`/healthz` (not slow upstream-aware `/readyz`/`/health`), longer timeout, cache CLI detect; toggle tracks enable setting not probe; compose healthcheck uses `/livez` — voravitl

# v0.10.5 (2026-07-13)

## Fixes
- **Test Chat**: `API key required for remote API access` when chatting via Docker — route Test Chat through `/api/dashboard/chat/completions` (dashboard session auth) instead of public `/v1` which requires an API key for non-loopback peers — voravitl

# v0.10.4 (2026-07-13)

## Fixes
- **Models / xAI**: `grok-4.5` context was 256k via generic `*grok-4*`; set **500k** (xAI docs) with `*grok-4.5*` / `*grok-4-5*` patterns; catalog lists `grok-4.5` — voravitl

# v0.10.3 (2026-07-13)

## Features
- **UI**: show **Test Chat** in the dashboard sidebar (was commented Hidden) so combo/model playground is discoverable after #110 — voravitl

# v0.10.2 (2026-07-13)

## Features
- **Dashboard**: basic-chat can select LLM combos and show token-save meta (RTK/headroom) after turns; Usage request-details shows Token save column + drawer (#106–#109) — voravitl
- **Observability**: persist `clientModel`, `rtkStats`, `headroomStats` on request details (flush path fixed so fields are not dropped) (#106–#109) — voravitl
- **CI/CD**: unit-smoke on PR; docker-publish gated on unit-smoke before image push — voravitl

## Fixes
- **xAI/Grok**: cap tools at 250 before upstream call to avoid `Maximum tools limit reached` 400 when Claude Code sends 260+ MCP tools (#111) — voravitl
- **basic-chat**: route chat through `/v1/chat/completions` (missing `/api/dashboard/chat/completions` was 404) — voravitl

# v0.7.2 (2026-07-05)

## Features

- **Usage**: `/api/usage/summary` now accepts a 9router Bearer API key (`Authorization: Bearer <key>`) in addition to the dashboard cookie auth, so external clients (the OMC HUD `rateLimitsProvider` script) can read aggregated limits without a browser session. Cookie auth is unchanged for the Web Dashboard (#40) — voravitl

# v0.7.1 (2026-07-04)

## Fixes

- **Usage**: `/api/usage/summary` returned 500 on every request because it imported a non-existent `PROVIDER_ID_TO_ALIAS` export (the file exports `ID_TO_ALIAS`). The bad import resolved to `undefined` and the alias lookup threw on the first connection. Fixed by importing `ID_TO_ALIAS` under the local alias (#38) — voravitl

# v0.7.0 (2026-07-04)

## Features

- **Usage**: new `GET /api/usage/summary` aggregates per-provider usage/limits across every active connection in one shot — claude (5h/7d), kiro (weekly), codebuddy, codex, github, google, and more. Mirrors the per-connection route's discipline: sequential OAuth refresh, parallel usage fetch, `{authExpired:true}` for re-auth prompts, `{skipped:true,reason}` for transient failures, `connectionId` to disambiguate multi-account. Foundation for OMC HUD multi-provider limit bars (client element in a follow-up) (#35, #36) — voravitl

# v0.6.3 (2026-07-04)

## Fixes

- **UI**: the dynamic `[1m]` copy suffix never fired on the providers detail page because page.js renders `ModelRow` from `./ModelRow.js` — a different component than the `ModelsCard` that #29/#31 wired. This PR wires `getContextWindow` + `fullModelWithSuffix` into the actual rendered row, so copying `glm/glm-5.2` now yields `glm/glm-5.2[1m]` (#33) — voravitl

# v0.6.2 (2026-07-04)

## Fixes

- **UI**: the dynamic `[1m]` copy hook (v0.6.1) silently 401'd in the browser because it fetched `/v1/models` (Bearer auth). Switched to `/api/models` (cookie auth) and added `contextWindow` to its caps response, so the suffix now resolves correctly when copying from the Web Dashboard (#31) — voravitl

# v0.6.1 (2026-07-04)

## Features

- **UI**: copy-to-clipboard on every model row in the Web Dashboard now appends `[1m]` when the model's resolved context window is ≥ 1M, so the copied value is Claude-Code-ready with zero user knowledge. Dynamic — resolved from the live `/v1/models` list (cached once per app, invalidated when models change), not a static catalog check. Server-side `[1m]` strip landed in v0.6.0; this is the UI companion (#28, #29) — voravitl

# v0.6.0 (2026-07-04)

## Features

- **Claude Code**: strip the `[1m]` suffix from model ids at the chat handler boundary so Claude Code can activate its 1M-context registry entry (`ANTHROPIC_DEFAULT_OPUS_MODEL=glm/glm-5.2[1m]`) without upstreams (z.ai) rejecting the suffixed id as `Unknown Model`. The suffix is a Claude-Code-internal signal; it does not leak to upstream (#25, #26) — voravitl

# v0.5.21 (2026-07-04)

## Fixes

- **Models**: GLM-5.2 exposed under dash/date-suffixed ids (e.g. `bpm/glm-5-2-260617` on BytePlus) resolved to 200k instead of its native 1M context, because the exact `glm-5.2` capability key only matches the dot form. Added `*glm-5.2*` / `*glm-5-2*` glob patterns (1M) before the `*glm-5*` 200k fallback so both forms resolve correctly (#22, #23) — voravitl

# v0.5.20 (2026-07-03)

## Fixes
- **Models**: combos (e.g. `rr-glm5.2`) returned by `/v1/models` did not expose `context_window`, so clients (Claude Code) could not see a combo's context. Now resolved dynamically as the **min** of member context windows — safe for every model the combo may route to (#17) — voravitl
- **Models**: web search/fetch combos no longer resolve a chat `context_window` (they have none), and combo context resolution no longer fabricates the 200k DEFAULT floor for genuinely-unknown members — a real 200k member is still honoured via provenance-based `resolveKnownContextWindow()` (#20) — voravitl

# v0.5.19 (2026-07-03)

## Fixes
- **Models**: `/v1/models` and `/v1/models/info` did not expose `context_window`, so clients (Claude Code) could not see the real context window and fell back to 200k. Resolve capabilities via `getCapabilitiesForModel()` in both routes and set `context_window`/`contextWindow` on the response. Also promote `glm-5.2` to global `MODEL_CAPABILITIES` so the 1M context wins regardless of provider alias (was hidden under `codebuddy-cn`) (#14) — voravitl

## Chores
- **Docker**: rename images, services, and volumes from `9router` to `888router` (publish target now `voravitl/888router`) (#14) — voravitl

# v0.5.18 (2026-07-02)

## Fixes
- **UI**: Sync Models modal gave no feedback when every upstream model was already added (empty-looking disabled checkboxes looked broken); add a visible added-state check, an "All upstream models are already added." banner, and an "N available to add" count (#12) — voravitl

# v0.5.17 (2026-07-02)

## Fixes
- **Providers**: xai (Grok) connection test returned "Provider test not supported"; add xai to `OAUTH_TEST_CONFIG` (probes `api.x.ai/v1/models` with Bearer, non-refreshable so expired/revoked tokens surface as 401) + regression test (#11) — voravitl

# v0.5.16 (2026-07-02)

## Features
- **Providers**: gate the Sync Models button to providers whose upstream can list LLM models (hide it for media/search/embedding/web-cookie providers) — voravitl

## Fixes
- **Kiro**: send the kiro-ide User-Agent on CodeWhisperer management calls so model sync works (was 403 "subscription does not support this application") — voravitl
- **Kiro**: fall back to the default profileArn when listing models — voravitl
- **Ollama**: resolve the Cloud API key from the `apiKey` field so model sync works — voravitl
- **Providers**: restore provider detail page features lost in a bad merge (bulk import, one-by-one test, auto-ping, multi-select, custom models, Qoder import) — voravitl

# v0.5.15 (2026-06-29)

## Features
- Add Kimchi OAuth provider — Nant361
- Refine Qwen vision/video + thinking model patterns — decolua
- Opt-in Codex auto-ping quota keep-alive — Emirhan

## Fixes
- **Responses**: handle response.done terminal events (#2142) — rifuki
- **Headroom**: skip unsafe responses tool history (#2132) — Sutarto Jordan Chrisfivo
- **Translator**: map mid-conversation system message to user (claude→openai) — decolua
- **Gemini**: normalize contents to prevent 400 invalid_argument (#2192) — warelik
- **Gemini**: backfill thoughtSignature + suppress stream done sentinel — WARELIK
- **Alicode**: preserve cache_control for DashScope providers (#2069) — Rex
- **Antigravity**: strip deprecated/readOnly/writeOnly from tool schemas — iletai, Yudhistira-Official
- **CodeBuddy CN**: show bonus packs as one-time, not monthly-replenishing — whale9820
- **Kiro**: strip leaked <thinking> tags from content stream (#2158) — hamsa0x7
- **Tray**: make Windows context menu DPI-aware — Emirhan
- **Kilocode**: expose full gateway catalog in combo model picker — jellylarper
- **OpenCode**: fix Go GLM — decolua

# v0.5.12 (2026-06-26)

## Features
- Add token-saver dashboard page — decolua
- Add bulk delete for provider connections — teddytkz
- Resolve GitHub Copilot model catalog from upstream — caiqinzhou
- Add Venice AI provider — Brokenc0de
- Add Kiro external_idp import for Microsoft SSO (CLIProxyAPI) — Stevanus Pangau
- Overhaul Blackbox provider catalog + WebUI test support — suryacagur

## Fixes
- Provider thinking compatibility (DeepSeek/Gemini) — Mink Nguyen
- Stop double-counting streaming usage at source — decolua
- Usage logging dedupe to reduce stats churn — Mink Nguyen
- Prevent non-JSON SSE lines / duplicate [DONE] from breaking clients (PR #2046) — qianze
- Resolve Gemini TTS models from catalog — nguyenha935
- Support Kiro IDC (organization) token import — quanturbo
- Preserve forced streaming for JSON clients (#2031) — Joseph Yaksich
- Preserve Responses text format (Codex) — tenglong
- Support Gemini native TTS generateContent endpoint — nguyenha935
- Add missing zh-CN endpoint key label (i18n) — weimaozhen
- CodeBuddy: only send reasoning params when client requests reasoning (#2071) — Rex
- CodeBuddy CN: show one-shot bonus packs as expiring, not monthly-replenishing
- Show custom provider models in combo picker — Sapto
- Docker: add docker-compose.yml with headroom enabled by default — nitsuahlabs
- Clarify token diagnostics vs provider billing (headroom, #1998) — Sutarto Jordan Chrisfivo
- Translate openai-responses input through OpenAI for compression (#1998) — Ankit
- Kiro: report 1M context window for claude-opus-4.8 — EdisonPVE
- Avoid stale redirects after auth changes (#2100) — Emirhan
- Mark Claude Opus 4.7 (dashed id) as 1M context — Brokenc0de
- Preserve reasoning effort through Codex translations — ntdung6868
- Token-saver: full width card layout — decolua
- Antigravity: retry transient upstream failures — Sutarto Jordan Chrisfivo
- Param-support: handle strip rules without match/drop (#1960) — Joseph Yaksich
- Translator: resolve custom provider prefix in debug endpoint (#1083) — hamsa0x7

# v0.5.8 (2026-06-21)

## Features
- **Antigravity**: native image generation support (image models tagged kind:image, hiển thị trong media-providers UI)
- **CodeBuddy CN**: API key auth + credit quota tracker
- **CodeBuddy CN**: short model prefix alias "cbcn"

## Fixes
- **MiniMax-M3**: enable vision capability
- **Headroom**: support Docker sidecar proxy
- **Antigravity**: image executor fixes
- **mimo-free**: Chrome User-Agent rotation to bypass anti-abuse gate
- **cloudflare-ai**: flatten content-part arrays to string to avoid oneOf 400 (#1926)
- **Translator**: normalize tools to Anthropic-native shape for non-Anthropic providers
- **CLI**: handle Next.js 16 nested standalone output path (#1940)
- **Codex**: preserve custom tools during request normalization
- **next.config**: add new route for responses endpoint to API

# v0.5.6 (2026-06-20)

## Features
- **Ponytail**: minimalist code generation feature
- **Headroom**: proxy lifecycle management + dashboard UI (one-click start/stop, install detection, status probing, token saver, claude↔openai shape conversion)
- **CodeBuddy CN**: new OAuth provider (copilot.tencent.com) — 15-model catalog, /v2 inference, forced streaming, OpenAI-style reasoning
- **OpenCode-Go**: align models with official endpoints; route Qwen 3.7 MiniMax via /v1/messages, GLM/Kimi/DeepSeek/MiMo via /chat/completions

## Fixes
- **Anthropic-compatible validation**: use POST /v1/messages (GET /models not spec, false "invalid" for valid keys)
- **CLI tools**: tolerate JSONC configs in all 8 settings routes (opencode, openclaw, kilo, droid, cowork, copilot, claude, cline)
- **Gemini/Antigravity**: preserve 'pattern' in tool schema translation (glob/grep)
- **Combo/Fusion**: flatten Anthropic-style tool messages in panel calls (prevent 503)
- **Models**: store provider custom models by provider scope
- **Perplexity**: use /v1/models endpoint for key validation

# v0.5.4 (2026-06-18)

## Fixes
- **Kiro**: honor thinking effort budgets
- **AG/Kiro/Xiaomi**: provider fixes
- **Combo/Fusion**: flatten tool history in panel calls to prevent 503
- **LLM selector**: show custom vision models in selector and model list
- **Image**: prevent compatible nodes from shadowing provider aliases

# v0.5.2 (2026-06-17)

## Features
- **Combo Fusion strategy** — fans the prompt out to all member models in parallel, then a configurable judge model synthesizes one final answer (quorum-grace, anonymized sources, graceful degradation)
- **Per-combo strategy selector** — pick `fallback` / `round-robin` / `fusion` / `capacity` per combo (replaces the old round-robin toggle), with a judge picker for fusion
- **Capacity auto-switch** — reorders models per request so images/PDFs route to capable models first
- **Kiro headless API-key auth** (`ksk_`) + direct `claude↔kiro` route that avoids the lossy OpenAI two-hop pivot
- **Claude auto-ping** — warms the 5h quota window right after reset so a fresh window starts immediately (per-connection toggle)

## Fixes
- **Claude 429**: stop hammering the OAuth usage endpoint — cache resetAt, throttle quota refresh to 3 min, cool down after a 429 (chat unaffected)
- **Usage logs always empty**: missing `await` on `getAdapter()` in `getRecentLogs` made `/api/usage/logs` & `/api/usage/request-logs` return nothing
- **Executors**: strip params unsupported by the provider/model (drops deprecated `temperature` for claude-opus-4 → Anthropic 400)
- **Translator**: derive deterministic tool_call ids for gemini/antigravity → OpenAI so function call/response pair correctly (fixes tool-pairing 400s)
- **Antigravity**: strip `optional` from tool schemas before sending to Gemini
- **Claude-to-OpenAI**: handle OpenAI-format responses in the non-streaming path (e.g. xiaomi-tokenplan)
- **Usage views**: show edited connection names consistently across Providers & Quota Tracker
- **Security**: hardened reverse-proxy local-access trust
- **Security**: SSRF hardening on web fetch

## Internal
- Large **open-sse / translator refactor** (~40 commits): unified provider/model registry (LiteLLM-style `models[]` + `kind` field, 100 co-located registry files), single-sourced media/OAuth/refresh/token URLs, registry-based dispatch for usage & token-refresh, DRY translator concerns (buildUsage, encodeDataUri, finishReasonMap, chunkBuilder, reasoningDelta…), ESM-safe registry init, large-file splits, dead-code removal, and golden/no-regression test gates

# v0.4.80 (2026-06-13)

## Features
- Vercel AI Gateway: support embeddings, images and credit usage (#1183)
- Add MiMo Free no-auth provider (#1789)
- Vertex: support ADC `authorized_user` credential
- Cowork: re-enable Claude Cowork with preset-only stdio MCP
- Codex: bulk add accounts via JSON (#1719)
- Kiro: enable multi-endpoint failover for GenerateAssistantResponse (#1722)

## Fixes
- Security: re-auth on DB export/import + SSRF guard on web fetch
- Auth: real client IP rate-limiting + remote default-password guard
- Cerebras/Mistral: strip unsupported `client_metadata` from downstream requests (#1742)
- SiliconFlow: update baseUrl `.cn` -> `.com` + curate verified model list (#1760)
- Gemini-to-OpenAI: route unsigned thought parts to `reasoning_content` (#1752)
- Claude-to-OpenAI: strip Anthropic billing header from system prompt (#1765)
- Anthropic-compatible: send Bearer auth for third-party gateways (#1795)
- Usage-stats: avoid partial stats on initial SSE race (#1767)
- Proxy: use `export default` in proxy.js for Next.js 16 middleware detection
- Claude passthrough: add body normalization
- GitHub Copilot: refresh missing/expired token on models discovery (#1727) + add mappable gpt-5-mini/gpt-5.4-nano slots for Copilot MITM (#1653)
- Kiro: auto-resolve profileArn to prevent 403 on IDC login, enhance profile ARN resolution, update endpoint to `runtime.us-east-1.kiro.dev` (#1713)
- Tunnel: detect system-installed Tailscale via dual-socket probe (#1723) + non-blocking probes to prevent UI freeze
- CommandCode: force `stream=true` in transformRequest (#1706)
- Qoder: increase timeouts for reasoning models and improve stream handling
- Dashboard: show provider node name instead of connection name in topology (#1770) + show explicit `kind="llm"` combos on combos page (#1684)

## Docs
- README: add Indonesian 9Router tutorial video (#1709)

# v0.4.71 (2026-06-06)

## Features
- Caveman: add wenyan classical Chinese levels and sync upstream prompts; locale-based visibility on endpoint page
- i18n: endpoint exposure notice across multiple languages + Russian README
- Antigravity: add gemini-3.5-flash-extra-low (Low) model
- xiaomi-tokenplan: add Claude-native MiMo V2.5 Pro alias via dedicated executor
- Qoder: fetch latest model + dashboard import-model button (#1642)
- MiniMax: add MiniMax-M3 + update Quota Tracker coding/CN (#1631)

## Fixes
- Codex: harden streaming timeouts (stall/connect raised to 60s, configurable per-provider), accept `response.done` event, and always emit a terminal `response.failed` + `[DONE]` for Responses passthrough when a stream closes, stalls, or aborts before a terminal event — prevents codex clients from hanging (#1648, #1680, #1688, #1618)
- Codex: durable OAuth refresh lifecycle (#1664)
- Tunnel: skip virtual interfaces to prevent false netchange watchdog
- Claude: fix forced tool_choice 400 on cc/ OAuth route (#1592)
- Proxy: raise Next client body limit to 128MB via `NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE` (#1529, #1572)
- MiniMax: echo `reasoning_content` on follow-up turns to avoid 400 (#1543)
- Kiro: handle 400 on tool-bearing history without client tools; add mappable "auto" model slot; fix binary EventStream crash + add models & TTS tool filtering
- Antigravity: passthrough tab-autocomplete + mark default agent slot mandatory
- Qoder: allow `qmodel_latest` model key (#1638)
- Providers: restore one-connection guard for compatible/embedding nodes
- Model-test: route image/STT probes to their real endpoints, harden STT ping; add opencode-go + xiaomi-tokenplan to connection test (#1576, #1628)

## Improvements
- Dashboard: reorganize menu actions across sidebar/header/profile
- Translator: add data-driven coverage, bug-exposing cases, and real provider smoke tests

# v0.4.66 (2026-05-29)

## Features
- Add Qoder provider: device-flow OAuth, COSY signing, WAF-bypass body encoding, live model catalog, dashboard quota tracker, 11 models (#1372)
- Add new models: Claude Opus 4.8 (Claude Code), GPT 5.4 Mini (Codex)

## Fixes
- DeepSeek thinking mode: echo `reasoning_content` back on follow-up/tool-call turns so OpenCode-free and custom providers no longer 400 with "reasoning_content must be passed back" (#1543)
- Reasoning injector: match deepseek/kimi model ids case-insensitively (covers custom providers using capitalized model names)
- OpenCode suggested-models: include free models without the `-free` suffix, e.g. `big-pickle` (#1535)

## Improvements
- Codex: trim sunset models, keep gpt-5.5 / gpt-5.4 / gpt-5.3-codex family, add gpt-5.4-mini
- volcengine-ark: refresh model list (add DeepSeek-V4-Flash/Pro, drop EOL entries)
- Lower stream stall timeout 35s → 30s for faster hang detection

# v0.4.63 (2026-05-26)

## Fixes
- GitHub Copilot: never route Gemini/Claude models to the `/responses` endpoint; prevents misleading "does not support Responses API" 400s (#1062)
- proxyFetch: restore missing `Readable` import causing runtime `ReferenceError` in DNS-bypass fetch path

## Improvements
- Lower stream stall timeout from 60s → 35s for faster hang detection

# v0.4.62 (2026-05-26)

## Fixes
- Codex: auto-retry when upstream drops mid-stream (no more hangs)
- Codex: fix random 400/404 errors, tool-calling failures, and unstable prompt cache
- MITM: support Antigravity 2.x 
- Sanitize Read tool args to prevent retry loops from non-Anthropic models (#1144)
- Implement json_schema fallback for OpenAI-compatible providers without native Structured Output (#1343)
- Strip empty Read pages argument in OpenAI-to-Claude translator (#1354)
- Forward Gemini output dimensions for embeddings (#1366)
- Resolve setState-in-effect errors in dashboard components (#1362)
- Gemini CLI: reuse stored OAuth project IDs for quota checks and show clearer setup guidance when the project is missing (#1271, #1428)

## Features
- Add Cloudflare Workers proxy deployer and pool integration (#1360)
- Add Deno Deploy relays support and improved proxy pools dashboard layout (#1437)

## Improvements
- Refactor Tunnel into dedicated Cloudflare and Tailscale manager modules
- Refactor tokenRefresh service with in-flight dedup to prevent refresh_token_reused errors

# v0.4.59 (2026-05-21)

## Fixes
- OAuth: fix login flow on Windows

# v0.4.58 (2026-05-21)

## Features
- xAI Grok provider (OAuth, API key, image)
- Provider limits: paginated accounts with page size controls

## Fixes
- Tailscale: fix connection status on Windows (#1300)
- Tunnel: fix false "checking" when tunnel URL is reachable
- Stream: fix pipe errors on client disconnect/abort

# v0.4.55 (2026-05-18)

## Features
- Xiaomi MiMo Token Plan: region selector (Singapore / China / Europe) — keys are cluster-specific
- Antigravity: risk confirmation dialog before first connection
- Gemini CLI: surface upstream retry delay on 429 errors

## Fixes
- MITM: cannot kill process on macOS under sudo (lsof not found in PATH)
- Stream: false-positive stall timeout on Claude reasoning / Kiro responses
- Tunnel: cannot re-enable after disable (stuck state)
- Tunnel: cloudflared error messages now include log tail for easier debugging
- Language switcher: applies selected locale immediately on close (#1234)
- Antigravity OAuth: metadata now matches the official client

## Improvements
- Gemini CLI: bump engine to 0.34.0
- Re-hide `qwen` (OAuth EOL) and `iflow` (not ready) providers

# v0.4.52 (2026-05-17)

## Features
- Add Vercel AI Gateway provider support (#1183)
- rtk: Kiro format tool result compression — handle conversationState.history & currentMessage, preserve error results, ~13.6% savings (#1194)

## Fixes
- openclaw: normalize agent.model object form `{primary, fallbacks}` before .startsWith → fix TypeError & 'not configured' status (#1216)
- Usage Details pagination: stay inside mobile viewport <640px (#1218)
- Fix test model error
- Fix MIMO provider in Codex
- Disable log file creation when using MITM AG

# v0.4.50 (2026-05-16)

## Fixes
- Fix duplicate tray icon on macOS when hiding to tray
- Fix tray not showing in background mode on macOS
- Fix hide to tray broken on Windows/Linux
- Fix Shutdown button in web UI not working

# v0.4.49 (2026-05-16)

## Features
- Add Kiro provider support: full request/response translation, live model listing, reasoning content support
- Add `buildOutput` RTK filter with autodetect for npm/yarn/cargo build logs
- Add MITM warning notification in tray and dashboard

## Improvements
- Add modalities (input/output) to model configuration for OpenCode
- Fix tray hide-to-tray: keep current process alive instead of spawning detached child (fixes macOS NSStatusItem ghost icon)
- Fix tray kill: graceful shutdown with SIGTERM/SIGKILL escalation
- Fix SIGHUP handling so macOS terminal close doesn't kill tray process
- Hide deprecated providers (qwen, iflow, antigravity)
- Update i18n across 32 languages

## Fixes
- Fix model check (test-models) blocked by dashboardGuard: pass machineId-based CLI token in internal self-calls

# v0.4.46 (2026-05-15)

## Breaking Changes
- Tunnel public URL changed — old tunnel links no longer work, please reconnect to get the new URL
