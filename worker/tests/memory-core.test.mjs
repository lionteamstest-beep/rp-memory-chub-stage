import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeText, tokenize, cosineSimilarity, rankMemories,
  isNearDuplicate, canonicalEntityKey, validGraphRelation, graphRelationRelevant, buildActiveSummary
} from "../memory-core.mjs";

test("normalization is Unicode-aware and canonicalizes Persian/English text", () => {
  assert.equal(normalizeText("  THE  Moon—Gate! "), "the moon gate");
  assert.equal(normalizeText("دروازهٔ شمالی"), normalizeText("دروازه شمالی"));
  assert.ok(tokenize("ماه در آسمان").includes("آسمان"));
  assert.deepEqual(tokenize("What color is the dragon's cloak?"), ["color", "dragon", "cloak"]);
});

test("cosine similarity handles identical, orthogonal and invalid vectors", () => {
  assert.ok(cosineSimilarity([1, 0], [1, 0]) > 0.999);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1], [1, 2]), 0);
});

test("hybrid ranking retrieves semantic matches and preserves active core facts", () => {
  const rows = [
    { id: 1, layer: "story", content: "The silver key opens the northern gate", importance: 4, confidence: 0.95, embedding_json: "[1,0]", created_at: new Date().toISOString() },
    { id: 2, layer: "core", content: "Mira is the keeper of the observatory", importance: 5, confidence: 1, embedding_json: "[0,1]", created_at: new Date().toISOString() },
    { id: 3, layer: "episodic", content: "A quiet afternoon passed", importance: 1, confidence: 0.8, embedding_json: "[0,0.1]", created_at: new Date().toISOString() }
  ];
  const result = rankMemories("Where is the key that unlocks the gate?", rows, [1, 0], 3);
  assert.ok(result.some(row => row.id === 1));
  assert.ok(result.some(row => row.id === 2), "core identity is always retained");
  assert.ok(result.find(row => row.id === 1).semanticScore > 0.99);
});

test("semantic duplicate detection catches paraphrases while retaining unrelated facts", () => {
  const memories = [{ id: 7, content: "Mira protects the northern gate", embedding_json: "[0.99,0.01]" }];
  assert.equal(isNearDuplicate("Mira guards the north gate", [1, 0], memories).duplicate, true);
  assert.equal(isNearDuplicate("The king owns a red ship", [0, 1], memories).duplicate, false);
});

test("graph relation validation and canonical entity identity are stable", () => {
  assert.equal(canonicalEntityKey("  Mira   Vale "), "mira vale");
  assert.equal(validGraphRelation({ subject: "Mira", predicate: "guards", object: "the gate" }), true);
  assert.equal(validGraphRelation({ subject: "Mira", predicate: "", object: "gate" }), false);
});

test("active memory summary is layered, deduplicated and bounded", () => {
  const summary = buildActiveSummary([
    { layer: "story", importance: 5, confidence: 1, content: "The silver key opens the gate." },
    { layer: "core", importance: 5, confidence: 1, content: "Mira is the keeper." },
    { layer: "character", importance: 4, confidence: 0.9, content: "Mira is the keeper." }
  ], 500);
  assert.ok(summary.startsWith("[core]"));
  assert.equal((summary.match(/Mira is the keeper/g) || []).length, 1);
  assert.ok(summary.length <= 500);
});


test("graph retrieval expands one hop from semantically matched memories", () => {
  const relation = {
    source_memory_id: 12,
    subject_entity_id: 4,
    object_entity_id: 9,
    subject: "Mika",
    predicate: "trusts",
    object_value: "Yuto",
    status: "active"
  };
  assert.equal(graphRelationRelevant("who betrayed her?", relation, new Set([4]), new Set()), true);
  assert.equal(graphRelationRelevant("who betrayed her?", { ...relation, source_memory_id: 99 }, new Set(), new Set([99])), true);
  assert.equal(graphRelationRelevant("who betrayed her?", { ...relation, source_memory_id: 99 }, new Set(), new Set()), false);
  assert.equal(graphRelationRelevant("", relation, new Set(), new Set()), true);
  assert.equal(graphRelationRelevant("", { ...relation, status: "conflicted" }, new Set(), new Set()), false);
});
