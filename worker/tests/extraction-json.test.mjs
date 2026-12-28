import test from "node:test";
import assert from "node:assert/strict";
import { parseExtractorJson, EXTRACTION_TRANSCRIPT_SQL, formatExtractionTranscript, hasExactEvidence } from "../extraction-json.mjs";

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

test("evidence validation requires an exact quote from the cited source message", () => {
  const rows = [{ id: 41, role: "user", content: "Mika keeps a small green notebook labeled ORBIT-73." }];
  assert.equal(hasExactEvidence({ evidenceMessageId: 41, evidenceQuote: "green notebook labeled ORBIT-73" }, rows), true);
  assert.equal(hasExactEvidence({ evidenceMessageId: 41, evidenceQuote: "Mika was given a green notebook" }, rows), false);
  assert.equal(hasExactEvidence({ evidenceMessageId: 99, evidenceQuote: "green notebook labeled ORBIT-73" }, rows), false);
});

test("long source messages retain a larger evidence window without exceeding the turn budget", () => {
  const transcript = formatExtractionTranscript([{ id: 7, role: "user", content: "x".repeat(6000) }]);
  assert.ok(transcript.length <= 4020);
  assert.ok(transcript.includes("x".repeat(3900)));
});
