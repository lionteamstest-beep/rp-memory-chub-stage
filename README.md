# RP Memory — Chub Stage

A Chub Stage adapter for the RP Memory system.

## Development

This repository preserves the official `@chub-ai/stages-ts` template structure and dependency versions.

```bash
yarn install
yarn dev
```

Build the distributable Stage package:

```bash
yarn build
```

## Chub configuration

The Stage metadata is in `public/chub_meta.yaml`. Configure these values in Chub after publishing:

- **RP Memory Server URL** — the public HTTPS origin of your RP Memory server.
- **Private RP Memory Access Token** — the bearer token configured on that server.
- **Memories to retrieve** — number of candidate memories requested per turn.
- **Local context character budget** — maximum local memory context size.

Do not commit server tokens or other secrets. The Stage iframe cannot connect to a phone's `127.0.0.1`; the remote server must be reachable over HTTPS.

## Isolation and persistence

- Canonical local state is stored in Chub `messageState`, so each chat/branch carries its own state snapshot.
- The Stage intentionally does not copy an entire story state into user-wide storage. That avoids leaking memories, relationships, or world state between unrelated stories.
- Remote story identity includes the per-chat `bridgeSessionId` as well as world and character metadata, preventing two separate chats with identical character cards/world names from silently sharing remote memories. Chub branch/fork behavior still requires runtime testing because branch-specific IDs are not yet confirmed from the Stage runtime.
- User/assistant archive IDs use Chub message identifiers where available so retries are idempotent.

## Lifecycle

- `beforePrompt`: load story context, retrieve remote memories, and archive the user turn.
- `afterResponse`: archive the assistant turn and submit model-proposed memory observations.
- Memory proposals remain pending for review by the RP Memory server; they are not automatically canonicalized by the Stage.

## Validation status

A successful local template build and a live Chub integration test are required before publishing. The remote bridge also needs a persistent deployment with authentication, CORS allowlisting, and tenant/story isolation configured.
