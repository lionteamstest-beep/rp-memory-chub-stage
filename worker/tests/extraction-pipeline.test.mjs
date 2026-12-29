import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("../index.js", import.meta.url), "utf8");

test("evidence validation checks the exact transcript sent to the extractor, including legacy fallback rows", () => {
  assert.match(worker, /hasExactEvidence\(item,\s*transcriptRows\)/);
  assert.doesNotMatch(worker, /hasExactEvidence\(item,\s*rows\.results\s*\|\|\s*\[\]\)/);
});

test("extraction queue is FIFO so older pending jobs cannot starve", () => {
  assert.match(worker, /ORDER BY created_at ASC,\s*source_message_id ASC LIMIT 1/);
});

test("semantic extractor requires structured entities, concepts, relations and evidence bundles", () => {
  assert.match(worker, /Every memory item MUST include layer, content, importance, confidence, evidence, entities, concepts and relations/);
  assert.match(worker, /1-3 independent evidence entries/);
  assert.match(worker, /Do not infer a romantic relationship from a teasing or leading question/);
});

test("independent checker receives graph facts as well as memory claims", () => {
  assert.match(worker, /evidence: item\.evidence, entities: item\.entities, concepts: item\.concepts, relations: item\.relations/);
  assert.match(worker, /verify every supplied entity \(including aliases\), concept and subject-predicate-object relation/);
});

test("extraction timing metrics are persisted and returned to Stage", () => {
  assert.match(worker, /INSERT INTO memory_extraction_metrics/);
  assert.match(worker, /avgQueueWaitMs/);
  assert.match(worker, /avgExtractorMs/);
});
