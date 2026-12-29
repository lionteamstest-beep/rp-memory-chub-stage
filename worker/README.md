# RP Memory bridge Worker

The deployed Worker source is `index.js`.

## Bindings

- `DB`: D1 database containing stories, characters, sessions, messages, memory candidates and accepted memories.
- `AI`: Cloudflare Workers AI binding.
- `RP_CHUB_API_TOKEN`: secret bearer token shared with the Chub Stage config.

## Automatic extraction

Every assistant-message commit creates a durable extraction job. The Worker follows the selected Chub message's parent chain (swipe/jump lineage), not sibling generations, and runs `@cf/meta/llama-3.3-70b-instruct-fp8-fast` in JSON mode. A separate `@cf/mistralai/mistral-small-3.1-24b-instruct` pass checks each candidate against its exact quoted evidence before it can become a memory.

Only explicit durable facts are considered. Facts are inserted as candidates and the D1 trigger accepts high-confidence candidates (confidence >= 0.80, importance >= 2, content length >= 15). The raw transcript is always committed first and remains safe if extraction fails.

## Free-usage guard

The Worker reserves no more than 160 neurons per extraction, up to 30 extraction requests and 4,800 reserved neurons per UTC day. Pending jobs remain queued when the budget is exhausted. Failed jobs are retried on subsequent assistant turns, up to five attempts. The checker is included in the daily reservation; the extraction allowance is capped at 25 jobs / 7,500 reserved neurons per UTC day, and embedding backfill is separately capped at 2,000 estimated neurons / 200 requests. The raw transcript archive is not blocked by AI failures.

## Database migrations

The D1 schema requires:
- `memory_extraction_jobs`
- `ai_usage_daily`
- `auto_accept_memory_candidate` trigger with the thresholds documented above.

Do not put the API token in this file or in source control.


## Semantic and graph memory (migration 0003)

- Accepted durable facts are embedded with Cloudflare Workers AI `@cf/baai/bge-m3` for multilingual semantic retrieval, with lexical overlap retained as a hybrid signal and a lexical-only fallback when embeddings are unavailable.
- Core and character facts are treated as active memory; the server rebuilds a compact per-scope active summary while retaining the complete archival memory set.
- Explicit entities, concepts and subject-predicate-object relations are stored with source-memory provenance and character POV witnesses. Contradictions are retained as `conflicted`; only an explicitly extracted correction supersedes a prior relation, preserving temporal history.
- Embedding work has a separate bounded daily reservation (up to 3,000 estimated neurons and 300 requests). Existing memories are backfilled gradually in small batches.
- Apply `0003_semantic_graph_memory.sql` and then `0004_branch_aware_transcript.sql` before deploying this Worker revision. Both are additive: the latter adds parent links, speaker IDs and a recoverable session head without deleting existing messages or memories.

Run architecture and Worker integration tests with `node --test worker/tests/*.test.mjs`. The integration suite uses an isolated in-memory SQLite database and deterministic Workers AI stubs; it exercises session authentication, branch-isolated swipe recall, reload head recovery, same-name bot identity separation, independent fact checking, multilingual semantic recall, negative recall, scope isolation, graph retrieval and temporal supersession without touching production D1 or calling paid services.
