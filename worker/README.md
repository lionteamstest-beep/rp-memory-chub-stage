# RP Memory bridge Worker

The deployed Worker source is `index.js`.

## Bindings

- `DB`: D1 database containing stories, characters, sessions, messages, memory candidates and accepted memories.
- `AI`: Cloudflare Workers AI binding.
- `RP_CHUB_API_TOKEN`: secret bearer token shared with the Chub Stage config.

## Automatic extraction

Every assistant-message commit creates a durable extraction job. The Worker reads up to the latest eight messages in the conversation, bounded to 2,500 transcript characters, and runs `@cf/meta/llama-3.3-70b-instruct-fp8-fast` in JSON mode.

Only explicit durable facts are considered. Facts are inserted as candidates and the D1 trigger accepts high-confidence candidates (confidence >= 0.80, importance >= 2, content length >= 15). The raw transcript is always committed first and remains safe if extraction fails.

## Free-usage guard

The Worker reserves no more than 160 neurons per extraction, up to 30 extraction requests and 4,800 reserved neurons per UTC day. Pending jobs remain queued when the budget is exhausted. Failed jobs are retried on subsequent assistant turns, up to three attempts. The raw transcript archive is not blocked by AI failures.

## Database migrations

The D1 schema requires:
- `memory_extraction_jobs`
- `ai_usage_daily`
- `auto_accept_memory_candidate` trigger with the thresholds documented above.

Do not put the API token in this file or in source control.
