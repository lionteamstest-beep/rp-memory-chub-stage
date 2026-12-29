# RP Memory — architecture inspirations

These percentages estimate how much of each project's relevant architectural patterns have been adapted into this RP Memory implementation. They are not percentages of copied source code. The implementation is original and remains within the existing Chub Stage + Cloudflare Worker + D1 architecture.

| Reference | Approx. pattern adoption | Adapted patterns | Still missing |
|---|---:|---|---|
| Mem0 | 80% | Durable fact extraction, multi-message evidence bundles, confidence/importance gates, exact and embedding-based deduplication, branch-scoped verified-memory context, multilingual vector + lexical retrieval, FIFO background processing and active summaries. | Full fact update/merge lifecycle, feedback-driven memory quality scoring and adaptive forgetting. |
| Graphiti | 70% | Entity-relation graph, multi-message source provenance, character witness scope, valid-from/valid-to, contradiction retention, explicit supersession history and one-hop graph expansion from recalled memories. | Full bi-temporal graph semantics, event-time correction workflows and multi-hop graph reasoning. |
| Cognee | 70% | Entity and concept extraction, concept links, graph + relational + vector-backed memory, retrieval of concepts/entities and one-hop relations associated with recalled facts. | Ontology discovery, multi-stage graph construction and graph reasoning/planning. |
| LangMem | 55% | Extract-and-contextualize, compare new claims against verified memory, independent evidence checking and structured memory updates. | Separate background reflection, memory evolution policies and user-configurable memory strategies. |
| Letta | 55% | Always-available core/character context, compact active memory summary, separate archival facts, bounded context injection and background work that does not block live replies. | Editable memory blocks, autonomous agent state management and scheduled reflection/dreaming. |
| RAID | 75% | Roleplay-first durable story facts, POV/witness filtering, character-specific knowledge scope, episodic/story/relationship layers, uncertainty and contradiction handling. | Full multi-character secret-sharing rules and reflective episodic reconstruction. |

## Design constraints

- Adapt patterns, not source-code chunks; preserve each reference project's license and attribution requirements.
- Keep one coherent service and one canonical D1 store. Do not install five independent memory engines.
- Preserve all existing transcript and memory rows. Migration 0003 is additive.
- Keep semantic retrieval optional at runtime: if Workers AI embeddings are unavailable or quota-limited, lexical + graph fallback remains available.
- Do not share memories across Chub chats/users until Chub provides a stable, verifiable user identity to the Stage. Random per-chat identities remain isolated rather than risking cross-user leakage.
- The current experiment branch does not deploy the Worker, run the D1 migration, or publish the Chub Stage.


## Semantic extraction and observability upgrade

The 0.13 design keeps a single extractor and a single independent checker rather than chaining extra model calls. The extractor receives up to 24 messages from the active branch plus a small set of verified same-scope memories for comparison. Every fact cites one or more exact source messages. The checker validates the combined quotes and graph assertions before storage.

The evidence bundle is stored independently of the transcript and memory text, so provenance survives later retrieval. The Worker records queue wait, transcript preparation, extractor, checker, embedding, persistence and total durations. These metrics are exposed to the Stage without making background extraction part of the live response path.

This remains a pattern-level adaptation, not copied implementation code. The D1 store and the existing seven-layer RP Memory model remain canonical.
