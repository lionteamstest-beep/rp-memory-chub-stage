# RP Memory — Chub Stage

A Chub Stage adapter for the RP Memory system, with automatic transcript archival and server-side long-term memory extraction.

## Development

```bash
yarn install
yarn dev
yarn build
```

## Chub configuration

No server URL or private access token is required. The Stage uses the published HTTPS bridge automatically and creates a cryptographically random credential scoped to each chat. The credential is stored with that chat's Stage state; it is never shared between chats or exposed as a server-wide key.

Optional settings are limited to:
- **Memories to retrieve** — number of relevant memories requested per turn.
- **Local context character budget** — maximum local context size.

The bridge applies per-session request limits and a bootstrap limit for new sessions. Server-side AI extraction also has a bounded daily allowance, so free usage is subject to service capacity and Cloudflare quotas. The Stage iframe cannot connect to a phone's `127.0.0.1`; the bridge is hosted over HTTPS.

## Persistence and extraction

- Every non-empty user and assistant message is archived verbatim to the remote D1 transcript independently of model-generated tags or memory instructions.
- The bridge queues extraction jobs in FIFO order and analyzes up to 24 messages from the active message-parent lineage, excluding sibling swipe branches. The semantic extractor searches for durable facts, entities, concepts, temporal changes and supported relationships; it can cite multiple exact source messages for one fact. An independent second model (`@cf/mistralai/mistral-small-3.1-24b-instruct`) checks the combined evidence before acceptance.
- Extraction compares new turns with existing verified memories to detect duplicates and changes, while treating that context as orientation rather than evidence. Unsupported links, leading questions and ambiguous pronouns are not promoted to canon.
- Accepted memories are stored in the seven RP Memory layers: core, character, relationship, story, semantic, episodic and world lore. Exact evidence quotes are persisted per candidate and accepted memory; graph retrieval expands one hop from semantically matched memories.
- The bridge reserves up to 7,500 Workers AI neurons/day for extraction and verification (25 attempts × 300 reserved neurons), plus up to 2,000 estimated neurons/day for embeddings. This keeps the planned reservation below the published 10,000-neuron free allowance, but actual model usage and Cloudflare limits can still cause jobs to wait.
- Raw transcript archival continues even if AI extraction is unavailable or the daily AI allowance is exhausted.
- The Stage displays archived-message and remote-memory counts separately from its local state memories.

## Isolation

- Story state and branch heads are stored in Chub `messageState`; remote session credentials are mirrored in `initState` and chat-wide `chatState` so a page reload or swipe does not silently create an empty session.
- Every new chat receives independent cryptographically random story and character namespace IDs; existing IDs are preserved so older sessions are not orphaned.
- Message IDs are qualified by stable Chub speaker IDs, content and parent IDs—not display names. Same-name bots cannot collide. The bridge verifies every archived message belongs to its authenticated chat session.
- Extracted facts are server-scoped to the authenticated character's POV; clients cannot inject wildcard or other-character witness IDs.
- Chat responses do not wait for Workers AI extraction. Transcript writes complete first, while extraction runs in the Worker background and failed/stale jobs remain retryable. Swipe/jump retrieval and extraction follow the selected parent chain, so sibling branches cannot leak their events into each other.

## Bridge deployment

The deployed Worker source is maintained in `worker/index.js`. It requires:
- D1 binding `DB`
- Workers AI binding `AI`
- secret binding `RP_CHUB_API_TOKEN`

The D1 schema includes `memory_extraction_jobs`, `ai_usage_daily` and additive migrations `0003_semantic_graph_memory.sql`, `0004_branch_aware_transcript.sql` and `0005_evidence_and_extraction_metrics.sql`. Apply all three migrations before deploying this Worker revision; migration 0005 adds evidence provenance and per-stage extraction timing without rewriting existing memory or transcript rows. The bridge reports recent average queue, total, extractor and checker durations to the Stage.

## Validation

A passing Stage build and unit tests confirm code-level behavior only. A real Chub turn is still required to verify end-to-end archival, AI extraction, candidate acceptance, evidence persistence and graph-assisted memory retrieval against the deployed Worker.
