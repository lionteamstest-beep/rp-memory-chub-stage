const LAYER_WEIGHT = Object.freeze({
  core: 1.45, character: 1.3, relationship: 1.25, world_lore: 1.15,
  semantic: 1.1, story: 1, episodic: 0.9
});

export function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

const STOP_WORDS = new Set(["a","an","and","are","as","at","be","but","by","for","from","how","i","in","is","it","of","on","or","that","the","this","to","was","what","when","where","which","who","why","with","در","از","به","با","را","که","این","آن","یک","و","یا","برای","چه","کدام","است","می","شود","ها","های"]);

export function tokenize(value) {
  return Array.from(new Set(normalizeText(value).split(" ").filter(token => token.length > 1 && !STOP_WORDS.has(token)))).slice(0, 64);
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return 0;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    const a = Number(left[i]), b = Number(right[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b; leftNorm += a * a; rightNorm += b * b;
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export function rankMemories(query, memories, queryVector, limit = 12, now = Date.now()) {
  const queryTokens = tokenize(query);
  const ranked = (Array.isArray(memories) ? memories : []).map(memory => {
    const content = String(memory.content || "");
    const memoryTokens = tokenize(content);
    const memorySet = new Set(memoryTokens);
    const overlap = queryTokens.reduce((count, token) => count + (memorySet.has(token) ? 1 : 0), 0);
    const lexical = queryTokens.length ? overlap / queryTokens.length : 0;
    let vector = [];
    try { vector = JSON.parse(memory.embedding_json || "[]"); } catch {}
    const semantic = cosineSimilarity(queryVector, vector);
    const importance = Math.max(1, Math.min(5, Number(memory.importance) || 1)) / 5;
    const confidence = Math.max(0, Math.min(1, Number(memory.confidence) || 0));
    const layer = LAYER_WEIGHT[memory.layer] || 1;
    const ageDays = Math.max(0, (now - (Date.parse(memory.created_at) || now)) / 86400000);
    const decay = memory.layer === "core" || memory.layer === "character" ? 1 : 0.82 + 0.18 * Math.exp(-ageDays / 180);
    const score = (semantic * 0.68 + lexical * 0.32) * 0.72 + importance * 0.18 + confidence * 0.10;
    return { ...memory, lexicalScore: lexical, semanticScore: semantic, score: score * layer * decay };
  }).filter(memory => {
    if (!queryTokens.length) return true;
    return memory.lexicalScore > 0 || memory.semanticScore >= 0.32
      || memory.layer === "core" || memory.layer === "character";
  }).sort((a, b) => b.score - a.score || Number(b.id) - Number(a.id));
  const active = ranked.filter(item => item.layer === "core" || item.layer === "character");
  const selected = [];
  for (const item of active) if (selected.length < 4) selected.push(item);
  for (const item of ranked) {
    if (selected.length >= Math.max(1, limit)) break;
    if (!selected.some(saved => saved.id === item.id)) selected.push(item);
  }
  return selected.slice(0, Math.max(1, limit));
}

export function isNearDuplicate(content, vector, memories, threshold = 0.94) {
  const normalized = normalizeText(content);
  for (const memory of memories || []) {
    if (normalizeText(memory.content) === normalized) return { duplicate: true, memoryId: memory.id, similarity: 1 };
    let existing = [];
    try { existing = JSON.parse(memory.embedding_json || "[]"); } catch {}
    const similarity = cosineSimilarity(vector, existing);
    if (similarity >= threshold) return { duplicate: true, memoryId: memory.id, similarity };
  }
  return { duplicate: false, memoryId: null, similarity: 0 };
}

export function canonicalEntityKey(value) {
  return normalizeText(value).replace(/\s+/g, " ").slice(0, 240);
}

export function graphRelationRelevant(query, relation, seedEntityIds = [], selectedMemoryIds = []) {
  const tokens = tokenize(query);
  if (!tokens.length) return relation?.status === "active";
  const haystack = tokenize(
    String(relation?.subject || "") + " " +
    String(relation?.predicate || "") + " " +
    String(relation?.object_value || "") + " " +
    String(relation?.object_entity_name || "")
  );
  if (tokens.some(token => haystack.includes(token))) return true;
  const seedEntities = seedEntityIds instanceof Set ? seedEntityIds : new Set(seedEntityIds || []);
  const selectedMemories = selectedMemoryIds instanceof Set ? selectedMemoryIds : new Set(selectedMemoryIds || []);
  return seedEntities.has(Number(relation?.subject_entity_id))
    || seedEntities.has(Number(relation?.object_entity_id))
    || selectedMemories.has(Number(relation?.source_memory_id));
}

export function validGraphRelation(relation) {
  return !!relation && typeof relation.subject === "string" && relation.subject.trim().length > 0
    && typeof relation.predicate === "string" && relation.predicate.trim().length > 0
    && typeof relation.object === "string" && relation.object.trim().length > 0;
}

export function buildActiveSummary(memories, maxChars = 3200) {
  const order = ["core", "character", "relationship", "world_lore", "semantic", "story", "episodic"];
  const chosen = [];
  const seen = new Set();
  for (const layer of order) {
    const rows = (memories || []).filter(memory => memory.layer === layer)
      .sort((a, b) => Number(b.importance) - Number(a.importance) || Number(b.confidence) - Number(a.confidence));
    for (const row of rows) {
      const key = normalizeText(row.content);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      chosen.push("[" + layer + "] " + String(row.content || "").trim());
    }
  }
  let summary = chosen.join("\n");
  if (summary.length > maxChars) summary = summary.slice(0, maxChars).replace(/\s+\S*$/, "") + "…";
  return summary;
}
