import test from "node:test";
import assert from "node:assert/strict";
import { parseExtractorJson, EXTRACTION_TRANSCRIPT_SQL, LEGACY_EXTRACTION_TRANSCRIPT_SQL, formatExtractionTranscript, hasExactEvidence, normalizeEvidence } from "../extraction-json.mjs";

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

test("queued extraction transcript follows only the selected branch parent chain", () => {
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("WITH RECURSIVE lineage"));
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("parent_message_id"));
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("WHERE id=? AND conversation_id=?"));
  assert.ok(LEGACY_EXTRACTION_TRANSCRIPT_SQL.includes("conversation_id=? AND id<=?"));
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
  assert.ok(transcript.length <= 4050);
  assert.ok(transcript.includes("x".repeat(3900)));
});


test("multi-message evidence validates each exact quote against its own transcript message", () => {
  const rows = [
    { id: 41, role: "assistant", content: "Mika says Yuto and Hana are the people she wants to discuss." },
    { id: 42, role: "assistant", content: "Mika says she walked in on the two people she trusted most." }
  ];
  const item = {
    evidence: [
      { messageId: 41, quote: "Yuto and Hana are the people she wants to discuss", role: "context" },
      { messageId: 42, quote: "the two people she trusted most", role: "supports" }
    ]
  };
  assert.equal(normalizeEvidence(item).length, 2);
  assert.equal(hasExactEvidence(item, rows), true);
  assert.equal(hasExactEvidence({ evidence: [...item.evidence, { messageId: 99, quote: "a missing source quote" }] }, rows), false);
  assert.equal(hasExactEvidence({ evidence: [{ messageId: 41, quote: "Yuto is her boyfriend" }] }, rows), false);
});

test("legacy single-quote evidence remains backward compatible", () => {
  const rows = [{ id: 7, content: "The old grey hoodie was left here two years ago." }];
  assert.equal(normalizeEvidence({ evidenceMessageId: 7, evidenceQuote: "left here two years ago" }).length, 1);
  assert.equal(hasExactEvidence({ evidenceMessageId: 7, evidenceQuote: "left here two years ago" }, rows), true);
});

test("extraction context now includes up to 24 messages without mixing sibling branches", () => {
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("LIMIT 24"));
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("ORDER BY lineage.depth ASC"), "branch transcript rows are reversed into chronological order");
  assert.ok(LEGACY_EXTRACTION_TRANSCRIPT_SQL.includes("LIMIT 24"));
  assert.ok(EXTRACTION_TRANSCRIPT_SQL.includes("parent_message_id"));
});
