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
- The bridge queues an extraction job for each assistant turn and analyzes only the active message-parent lineage, excluding sibling swipe branches. An independent second model (`@cf/mistralai/mistral-small-3.1-24b-instruct`) verifies every candidate against its exact source quote before acceptance.
- Extraction is constrained to explicit, durable, story-relevant facts. It excludes filler, transient narration, speculation and out-of-character personal details.
- Accepted memories are stored in the seven RP Memory layers: core, character, relationship, story, semantic, episodic and world lore.
- The bridge reserves at most 4,800 Workers AI neurons per UTC day for this project (30 requests × 160 reserved neurons); jobs remain queued when the daily budget is reached. Workers AI currently includes 10,000 neurons/day at no charge; this project deliberately caps its own reservation below that limit.
- Raw transcript archival continues even if AI extraction is unavailable or the daily AI allowance is exhausted.
- The Stage displays archived-message and remote-memory counts separately from its local state memories.

## Isolation

- Canonical local state is stored in Chub `messageState`, scoped to each chat/branch.
- Every new chat receives independent cryptographically random story and character namespace IDs; existing IDs are preserved so older sessions are not orphaned.
- The bridge verifies that every archived message ID belongs to its authenticated chat session. A client cannot submit another chat's transcript under its own session.
- Extracted facts are server-scoped to the authenticated character's POV; clients cannot inject wildcard or other-character witness IDs.
- Chat responses do not wait for Workers AI extraction. Transcript writes complete first, while extraction runs in the Worker background and failed/stale jobs remain retryable.

## Bridge deployment

The deployed Worker source is maintained in `worker/index.js`. It requires:
- D1 binding `DB`
- Workers AI binding `AI`
- secret binding `RP_CHUB_API_TOKEN`

The D1 schema includes `memory_extraction_jobs` and `ai_usage_daily`; the automatic acceptance trigger stores high-confidence, durable candidate facts in `memories`.

## Validation

A passing Stage build confirms compilation only. A real Chub turn is still required to verify end-to-end archival, AI extraction, candidate acceptance and memory retrieval against the deployed Worker.
