# RP Memory bridge Worker

The deployed Worker source is `index.js`.

## Bindings

- `DB`: D1 database containing stories, characters, sessions, messages, memory candidates and accepted memories.
- `AI`: Cloudflare Workers AI binding.
- `RP_CHUB_API_TOKEN`: secret bearer token shared with the Chub Stage config.

## Automatic extraction

Every assistant-message commit creates a durable extraction job. The Worker follows up to 24 messages in the selected Chub parent chain (swipe/jump lineage), never sibling generations. The semantic extractor looks for durable facts, named entities, concepts, relationships, temporal changes and causal links; a single fact may cite multiple exact messages. A separate `@cf/mistralai/mistral-small-3.1-24b-instruct` pass checks the combined evidence and every graph assertion before acceptance.

Only explicit, durable facts supported by the cited transcript are considered. Verified memories retain exact quote provenance for every supporting message. Existing branch-scoped memories help detect duplicates and changes but are never treated as evidence for a new claim. The raw transcript is always committed first and remains safe if extraction fails.

## Free-usage guard

The Worker reserves up to 300 neurons per extraction-and-check attempt, up to 25 attempts and 7,500 reserved neurons per UTC day. Pending jobs remain queued when the budget is exhausted. Failed jobs are retried on subsequent assistant turns, up to five attempts. Embedding backfill is separately capped at 2,000 estimated neurons / 200 requests. The raw transcript archive is not blocked by AI failures.

## Database migrations

The D1 schema requires:
- `memory_extraction_jobs`
- `ai_usage_daily`
- `auto_accept_memory_candidate` trigger with the thresholds documented above.

Do not put the API token in this file or in source control.


## Semantic and graph memory (migration 0003)

- Accepted durable facts are embedded with Cloudflare Workers AI `@cf/baai/bge-m3` for multilingual semantic retrieval, with lexical overlap retained as a hybrid signal and a lexical-only fallback when embeddings are unavailable.
- Core and character facts are treated as active memory; the server rebuilds a compact per-scope active summary while retaining the complete archival memory set.
- Explicit entities, scoped aliases, concepts and subject-predicate-object relations are stored with source-memory provenance and character POV witnesses. Alias resolution is conservative: a canonical entity name takes precedence over an alias collision, and only explicitly established aliases are persisted. Contradictions are retained as `conflicted`; only an explicitly extracted correction supersedes a prior relation, preserving temporal history.
- Embedding work has a separate bounded daily reservation (up to 2,000 estimated neurons and 200 requests). Existing memories are backfilled gradually in small batches.
- Apply `0003_semantic_graph_memory.sql`, then `0004_branch_aware_transcript.sql`, then `0005_evidence_and_extraction_metrics.sql` before deploying Worker 0.13. All are additive. Migration 0005 adds exact multi-message evidence provenance and per-stage extraction timing metrics; it does not rewrite or delete existing transcript or memory rows.

Run architecture and Worker integration tests with `node --test worker/tests/*.test.mjs`. The integration suite uses an isolated in-memory SQLite database and deterministic Workers AI stubs; it exercises session authentication, branch-isolated swipe recall, reload head recovery, same-name bot identity separation, independent fact checking, multilingual semantic recall, negative recall, scope isolation, graph retrieval, temporal supersession and evidence provenance without touching production D1 or calling paid services. The Worker records queue wait, total extraction, transcript, extractor, checker, embedding and persistence durations; recent averages are exposed to Stage.
