# RP Memory — architecture inspirations

These percentages estimate how much of each project's relevant architectural patterns have been adapted into this RP Memory implementation. They are not percentages of copied source code. The implementation is original and remains within the existing Chub Stage + Cloudflare Worker + D1 architecture.

| Reference | Approx. pattern adoption | Adapted patterns | Still missing |
|---|---:|---|---|
| Mem0 | 70% | Durable fact extraction, confidence/importance gates, exact and embedding-based deduplication, multilingual vector + lexical retrieval, scoped memory records, active summary. | Full fact update/merge lifecycle and advanced memory feedback loops. |
| Graphiti | 60% | Entity-relation graph, source provenance, character witness scope, valid-from/valid-to, contradiction retention and explicit supersession history. | Full bi-temporal graph semantics, event-time correction workflows and graph traversal engine. |
| Cognee | 65% | Entity and concept extraction, concept links, graph + relational + vector-backed memory, retrieval of concepts/entities associated with recalled facts. | Full ontology discovery, multi-stage graph construction and graph reasoning/planning. |
| Letta | 50% | Always-available core/character context, compact active memory summary, separate archival facts and bounded context injection. | Editable memory blocks, autonomous agent state management and scheduled reflection/dreaming. |
| RAID | 75% | Roleplay-first durable story facts, POV/witness filtering, character-specific knowledge scope, episodic/story/relationship layers, uncertainty and contradiction handling. | Full multi-character secret-sharing rules and reflective episodic reconstruction. |

## Design constraints

- Adapt patterns, not source-code chunks; preserve each reference project's license and attribution requirements.
- Keep one coherent service and one canonical D1 store. Do not install five independent memory engines.
- Preserve all existing transcript and memory rows. Migration 0003 is additive.
- Keep semantic retrieval optional at runtime: if Workers AI embeddings are unavailable or quota-limited, lexical + graph fallback remains available.
- Do not share memories across Chub chats/users until Chub provides a stable, verifiable user identity to the Stage. Random per-chat identities remain isolated rather than risking cross-user leakage.
- The current experiment branch does not deploy the Worker, run the D1 migration, or publish the Chub Stage.
