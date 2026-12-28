import test from "node:test";
import assert from "node:assert/strict";
import { parseExtractorJson, EXTRACTION_TRANSCRIPT_SQL, formatExtractionTranscript } from "../extraction-json.mjs";

test("extractor accepts a valid JSON object", () => {
  assert.deepEqual(parseExtractorJson('{"memories":[]}'), { memories: [] });
});

test("extractor strips a JSON markdown fence", () => {
  assert.deepEqual(parseExtractorJson('```json\n{"memories":[]}\n```'), { memories: [] });
});

test("extractor isolates a JSON object from surrounding model text", () => {
  assert.deepEqual(parseExtractorJson('Result:\n{"memories":[]}\nDone.'), { memories: [] });
});


test("extractor handles braces inside quoted strings and ignores trailing prose", () => {
  const raw = String.raw`Preface
{"memories":[{"content":"brace } inside text"}]}
trailing }`;
  assert.equal(parseExtractorJson(raw).memories[0].content, "brace } inside text");
});

test("extractor rejects truncated JSON instead of silently storing partial facts", () => {
  assert.throws(() => parseExtractorJson('{"memories":[{"content":"unfinished'), /incomplete JSON/);
});

test("queued extraction transcript is bounded to its source message", () => {
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("SELECT id,role,content FROM messages WHERE conversation_id=? AND id<=? ORDER BY id DESC LIMIT 12"));
});

test("extraction transcript is restored to chronological order", () => {
  const transcript = formatExtractionTranscript([
    { id: 12, role: "assistant", content: "Mika confirms the fact." },
    { id: 11, role: "user", content: "Mika keeps a blue notebook." }
  ]);
  assert.equal(transcript, "[MESSAGE_ID=11][PLAYER]: Mika keeps a blue notebook.\n[MESSAGE_ID=12][CHARACTER]: Mika confirms the fact.");
});
