import test from "node:test";
import assert from "node:assert/strict";
import { parseExtractorJson } from "../index.js";

test("extractor accepts a valid JSON object", () => {
  assert.deepEqual(parseExtractorJson('{"memories":[]}'), { memories: [] });
});

test("extractor strips a JSON markdown fence", () => {
  assert.deepEqual(parseExtractorJson('```json\n{"memories":[]}\n```'), { memories: [] });
});

test("extractor isolates a JSON object from surrounding model text", () => {
  assert.deepEqual(parseExtractorJson('Result:\n{"memories":[]}\nDone.'), { memories: [] });
});

test("extractor rejects truncated JSON instead of silently storing partial facts", () => {
  assert.throws(() => parseExtractorJson('{"memories":[{"content":"unfinished'), /incomplete JSON/);
});
