### Added

- **Evaluation requests automatically batch large question sets in parallel.** Slots in `llm.toml` accept a positive integer `maxQuestions` that follows each target model (including fallbacks); when omitted, `openai-decisions-v1` defaults to `400` and other evaluation protocols send a single request. Batches run in parallel, validate independently, cancel siblings on failure, and merge `answers`, `usage`, and `providerMetadata` confidence maps. See [evaluation](../reference/evaluation.md) and [slots](../reference/slots.md).
- **Partial refusals can be omitted instead of failing the whole evaluation call.** `gateway.evaluate()`, evaluation adapters, and plugin `ctx.gateway.evaluate()` accept `onRefusal?: "fail" | "omit"` (default `"fail"`). With `"omit"`, refused questions are omitted from `answers` and listed in `result.refused`; all-refused calls and unnamed or unrecognized refusals still throw `REFUSAL`. See [evaluation](../reference/evaluation.md).

### Fixed

- **A slot with an evaluation protocol stays an evaluation slot when its model is also a known chat model.** Capability inference no longer replaces its `evaluation` output with the chat model's `text`. See [evaluation](../reference/evaluation.md).
- **Non-2xx evaluation HTTP errors keep the provider's error explanation.** Evaluation adapters now parse error bodies through the shared HTTP response path used by text requests instead of discarding the response body. See [evaluation](../reference/evaluation.md).
