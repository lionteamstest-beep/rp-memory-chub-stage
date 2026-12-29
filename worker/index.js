"use strict";

import { rankMemories, isNearDuplicate, canonicalEntityKey, validGraphRelation, buildActiveSummary, graphRelationRelevant } from "./memory-core.mjs";
import { parseExtractorJson, EXTRACTION_TRANSCRIPT_SQL, LEGACY_EXTRACTION_TRANSCRIPT_SQL, formatExtractionTranscript, hasExactEvidence, normalizeEvidence } from "./extraction-json.mjs";

const LAYERS = new Set(["core","character","relationship","story","semantic","episodic","world_lore"]);
const MAX_BODY = 1024 * 1024;
const WORKER_VERSION = "0.1.0-exp.20261229.13";
const CHECKER_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";

function response(data, status, origin) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-max-age": "86400"
  };
  const code = status || 200;
  const payload = data && typeof data === "object" && !Array.isArray(data) ? { ...data, workerVersion: WORKER_VERSION } : data;
  return new Response(code === 204 ? null : JSON.stringify(payload), { status: code, headers });
}
function fail(message, status) { const e = new Error(message); e.status = status || 400; throw e; }
function clean(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max || 2000);
}
function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
async function sha256(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
}
async function authorized(request, env) {
  const expected = String(env.RP_CHUB_API_TOKEN || "");
  if (!expected) fail("Bridge is not configured", 503);
  const supplied = String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!supplied || supplied.length > 512) fail("Unauthorized", 401);
  const a = await sha256(expected), b = await sha256(supplied);
  let diff = supplied.length ^ expected.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (diff !== 0) fail("Unauthorized", 401);
}
function bearer(request) {
  return String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
}
async function rateLimitBootstrap(request, env) {
  const ipHash = await sha256(request.headers.get("cf-connecting-ip") || "unknown");
  const window = new Date().toISOString().slice(0, 13);
  const row = await env.DB.prepare(
    "INSERT INTO chub_bootstrap_limits(ip_hash,window_start,request_count) VALUES(?,?,1) " +
    "ON CONFLICT(ip_hash) DO UPDATE SET request_count=CASE WHEN window_start=? THEN request_count+1 ELSE 1 END,window_start=? RETURNING request_count"
  ).bind(ipHash, window, window, window).first();
  if (Number(row?.request_count || 0) > 40) fail("Too many new sessions from this network; try again later", 429);
}
async function authorizeSession(request, env, x) {
  const sessionId = clean(x?.sessionId, 300);
  const token = bearer(request);
  if (!sessionId || !/^[a-f0-9]{64}$/i.test(token)) fail("Unauthorized", 401);
  const tokenHash = await sha256(token);
  const window = new Date().toISOString().slice(0, 16);
  const row = await env.DB.prepare(
    "UPDATE chub_sessions SET request_count=CASE WHEN request_window=? THEN request_count+1 ELSE 1 END,request_window=? " +
    "WHERE id=? AND access_token_hash=? RETURNING request_count"
  ).bind(window, window, sessionId, tokenHash).first();
  if (!row) fail("Unauthorized", 401);
  if (Number(row.request_count || 0) > 90) fail("Session request limit reached; retry next minute", 429);
}
async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY) fail("Request too large", 413);
  const raw = await request.text();
  if (raw.length > MAX_BODY) fail("Request too large", 413);
  try { return raw ? JSON.parse(raw) : {}; } catch { fail("Invalid JSON", 400); }
}
function queryTokens(query) {
  return Array.from(new Set((String(query || "").toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).slice(0, 12)));
}

function embeddingVectors(result, expectedCount) {
  const data = result?.data || result?.embeddings || result?.vectors || result?.result?.data;
  if (!Array.isArray(data)) return [];
  if (data.length && Array.isArray(data[0]) && data[0].every(value => Number.isFinite(Number(value)))) return data.slice(0, expectedCount).map(vector => vector.map(Number));
  if (data.length && data[0] && Array.isArray(data[0].values)) return data.slice(0, expectedCount).map(item => item.values.map(Number));
  return [];
}
async function embedTexts(env, texts) {
  if (!env.AI || typeof env.AI.run !== "function" || !texts.length) return [];
  const cleaned = texts.map(value => clean(value, 6000));
  const estimatedTokens = Math.max(1, Math.ceil(cleaned.reduce((sum, value) => sum + value.length, 0) / 4));
  const reserve = await env.DB.prepare("INSERT INTO ai_usage_daily(day,requests,reserved_neurons,actual_neurons,embedding_reserved_neurons,embedding_requests) VALUES(?,0,0,0,?,1) ON CONFLICT(day) DO UPDATE SET embedding_reserved_neurons=embedding_reserved_neurons+excluded.embedding_reserved_neurons,embedding_requests=embedding_requests+1,updated_at=CURRENT_TIMESTAMP WHERE embedding_reserved_neurons+excluded.embedding_reserved_neurons<=2000 AND embedding_requests<200 RETURNING embedding_requests").bind(new Date().toISOString().slice(0,10), estimatedTokens * 0.002).first();
  if (!reserve) return [];
  const result = await env.AI.run("@cf/baai/bge-m3", { text: cleaned, truncate_inputs: true });
  return embeddingVectors(result, cleaned.length);
}
async function embedUnembeddedMemories(env, storyId, characterId) {
  const rows = await env.DB.prepare("SELECT id,content FROM memories WHERE story_id=? AND character_id=? AND embedding_json IS NULL AND content NOT LIKE 'TEST-ONLY MEMORY:%' ORDER BY id DESC LIMIT 20").bind(storyId, characterId).all();
  const items = rows.results || []; if (!items.length) return 0;
  const vectors = await embedTexts(env, items.map(row => row.content)); let updated = 0;
  for (let i = 0; i < Math.min(items.length, vectors.length); i++) {
    if (!Array.isArray(vectors[i]) || !vectors[i].length) continue;
    await env.DB.prepare("UPDATE memories SET embedding_json=?,embedding_model='@cf/baai/bge-m3',embedded_at=CURRENT_TIMESTAMP WHERE id=? AND embedding_json IS NULL").bind(JSON.stringify(vectors[i]), items[i].id).run(); updated++;
  }
  return updated;
}

async function embedNextUnembeddedMemories(env, limit = 8) {
  // Backfill is global rather than tied to whichever character happens to chat
  // next. It runs only in waitUntil, so old records gradually become semantic
  // searchable without delaying a live response.
  const rows = await env.DB.prepare(
    "SELECT id,content FROM memories WHERE embedding_json IS NULL AND content NOT LIKE 'TEST-ONLY MEMORY:%' ORDER BY id ASC LIMIT ?"
  ).bind(Math.round(clamp(limit, 1, 20, 8))).all();
  const items = rows.results || [];
  if (!items.length) return 0;
  const vectors = await embedTexts(env, items.map(row => row.content));
  let updated = 0;
  for (let i = 0; i < Math.min(items.length, vectors.length); i++) {
    if (!Array.isArray(vectors[i]) || !vectors[i].length) continue;
    const result = await env.DB.prepare(
      "UPDATE memories SET embedding_json=?,embedding_model='@cf/baai/bge-m3',embedded_at=CURRENT_TIMESTAMP WHERE id=? AND embedding_json IS NULL"
    ).bind(JSON.stringify(vectors[i]), items[i].id).run();
    updated += Number(result.meta?.changes || 0);
  }
  return updated;
}
async function entityId(env, storyId, characterId, name, type) {
  const display = clean(name, 240), canonical = canonicalEntityKey(display); if (!canonical) return null;
  const existingEntity = await env.DB.prepare("SELECT id FROM memory_entities WHERE story_id=? AND character_id=? AND canonical_name=?").bind(storyId,characterId,canonical).first();
  if (existingEntity?.id) return Number(existingEntity.id);
  const alias = await env.DB.prepare("SELECT entity_id FROM memory_entity_aliases WHERE story_id=? AND character_id=? AND canonical_alias=?").bind(storyId,characterId,canonical).first();
  if (alias?.entity_id) return Number(alias.entity_id);
  await env.DB.prepare("INSERT OR IGNORE INTO memory_entities(story_id,character_id,canonical_name,display_name,entity_type) VALUES(?,?,?,?,?)").bind(storyId, characterId, canonical, display, clean(type,60) || "unknown").run();
  const row = await env.DB.prepare("SELECT id FROM memory_entities WHERE story_id=? AND character_id=? AND canonical_name=?").bind(storyId, characterId, canonical).first();
  return row ? Number(row.id) : null;
}
async function messageLineageIds(env, headMessageId) {
  const id = Number(headMessageId || 0);
  if (!Number.isSafeInteger(id) || id <= 0) return new Set();
  const rows = await env.DB.prepare(
    "WITH RECURSIVE lineage(id,parent_message_id,depth) AS (" +
    " SELECT id,parent_message_id,0 FROM messages WHERE id=?" +
    " UNION ALL SELECT parent.id,parent.parent_message_id,lineage.depth+1 FROM messages parent" +
    " JOIN lineage ON parent.id=lineage.parent_message_id WHERE lineage.depth<5000" +
    ") SELECT id FROM lineage"
  ).bind(id).all();
  const ids = new Set((rows.results || []).map(row => Number(row.id)));
  // Pre-branch-aware sessions have no parent/speaker metadata. Preserve their
  // historical recall by treating the legacy prefix as one transcript. Once
  // a message has branch metadata, only its explicit parent chain is followed.
  const head = await env.DB.prepare(
    "SELECT session_id,parent_message_id,speaker_id FROM messages WHERE id=?"
  ).bind(id).first();
  if (head && head.parent_message_id == null && !head.speaker_id) {
    const legacy = await env.DB.prepare(
      "SELECT id FROM messages WHERE session_id=? AND id<=? ORDER BY id DESC LIMIT 5000"
    ).bind(head.session_id,id).all();
    for (const row of legacy.results || []) ids.add(Number(row.id));
  }
  return ids;
}

async function persistGraphFacts(env, scope, memoryId, sourceMessageId, item) {
  const lineageIds = await messageLineageIds(env, sourceMessageId);
  const witnesses = JSON.stringify([scope.characterId]), entityIds = new Map();
  for (const entity of (Array.isArray(item.entities) ? item.entities.slice(0,12) : [])) {
    if (!entity || typeof entity.name !== "string") continue;
    const id = await entityId(env, scope.storyId, scope.characterId, entity.name, entity.type); if (!id) continue;
    entityIds.set(canonicalEntityKey(entity.name), id);
    await env.DB.prepare("INSERT OR IGNORE INTO memory_entity_links(memory_id,entity_id,role,confidence,source_message_id,witness_ids_json) VALUES(?,?,?,?,?,?)").bind(memoryId,id,clean(entity.role,60)||"mentioned",clamp(entity.confidence,0,1,0.85),sourceMessageId,witnesses).run();
    for (const aliasName of (Array.isArray(entity.aliases) ? entity.aliases.slice(0, 8) : [])) {
      const aliasDisplay = clean(aliasName, 180), aliasCanonical = canonicalEntityKey(aliasDisplay);
      if (!aliasCanonical || aliasCanonical === canonicalEntityKey(entity.name)) continue;
      const canonicalCollision = await env.DB.prepare("SELECT id FROM memory_entities WHERE story_id=? AND character_id=? AND canonical_name=?").bind(scope.storyId,scope.characterId,aliasCanonical).first();
      if (canonicalCollision?.id && Number(canonicalCollision.id) !== Number(id)) continue;
      await env.DB.prepare("INSERT OR IGNORE INTO memory_entity_aliases(story_id,character_id,entity_id,canonical_alias,display_alias,confidence,source_message_id) VALUES(?,?,?,?,?,?,?)")
        .bind(scope.storyId,scope.characterId,id,aliasCanonical,aliasDisplay,clamp(entity.confidence,0,1,0.85),sourceMessageId).run();
    }
  }
  for (const concept of (Array.isArray(item.concepts) ? item.concepts.slice(0,10) : [])) {
    const display=clean(concept,180), canonical=canonicalEntityKey(display); if(!canonical) continue;
    await env.DB.prepare("INSERT OR IGNORE INTO memory_concepts(story_id,character_id,canonical_name,display_name) VALUES(?,?,?,?)").bind(scope.storyId,scope.characterId,canonical,display).run();
    const row=await env.DB.prepare("SELECT id FROM memory_concepts WHERE story_id=? AND character_id=? AND canonical_name=?").bind(scope.storyId,scope.characterId,canonical).first();
    if(row) await env.DB.prepare("INSERT OR IGNORE INTO memory_concept_links(memory_id,concept_id,confidence) VALUES(?,?,?)").bind(memoryId,Number(row.id),clamp(item.confidence,0,1,0.85)).run();
  }
  for (const relation of (Array.isArray(item.relations) ? item.relations.slice(0,12) : [])) {
    if(!validGraphRelation(relation)) continue;
    const subjectId=entityIds.get(canonicalEntityKey(relation.subject)) || await entityId(env,scope.storyId,scope.characterId,relation.subject,"unknown");
    const objectId=entityIds.get(canonicalEntityKey(relation.object)) || await entityId(env,scope.storyId,scope.characterId,relation.object,"unknown");
    if(!subjectId || !objectId) continue;
    const predicate=clean(relation.predicate,120).toLocaleLowerCase();
    const existing=await env.DB.prepare("SELECT id,object_value,source_message_id FROM memory_relations WHERE story_id=? AND character_id=? AND subject_entity_id=? AND predicate=? AND status IN ('active','conflicted') ORDER BY id DESC LIMIT 50").bind(scope.storyId,scope.characterId,subjectId,predicate).all();
    let status="active", supersedesId=null;
    // A correction in one swipe must not rewrite facts in sibling swipes.
    const branchExisting=(existing.results||[]).filter(previous=>previous.source_message_id==null||lineageIds.has(Number(previous.source_message_id)));
    for(const previous of branchExisting){
      if(canonicalEntityKey(previous.object_value)===canonicalEntityKey(relation.object)) continue;
      if(relation.supersedes_previous===true){ supersedesId=Number(previous.id); }
      else { status="conflicted"; }
    }
    await env.DB.prepare("INSERT INTO memory_relations(story_id,character_id,subject_entity_id,predicate,object_entity_id,object_value,valid_from,valid_to,status,confidence,source_memory_id,source_message_id,witness_ids_json,supersedes_relation_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(scope.storyId,scope.characterId,subjectId,predicate,objectId,clean(relation.object,240),clean(relation.valid_from,80)||null,clean(relation.valid_to,80)||null,status,clamp(relation.confidence,0,1,item.confidence||0.85),memoryId,sourceMessageId,witnesses,supersedesId).run();
  }
}
async function refreshActiveSummary(env, storyId, characterId) {
  const rows=await env.DB.prepare("SELECT id,layer,content,importance,confidence,created_at FROM memories WHERE story_id=? AND character_id=? AND content NOT LIKE 'TEST-ONLY MEMORY:%' AND layer IN ('core','character','relationship','world_lore','semantic') ORDER BY importance DESC,confidence DESC,id DESC LIMIT 100").bind(storyId,characterId).all();
  const memories=rows.results||[], summary=buildActiveSummary(memories,3200);
  await env.DB.prepare("INSERT INTO memory_summaries(story_id,character_id,summary,source_memory_count,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(story_id,character_id) DO UPDATE SET summary=excluded.summary,source_memory_count=excluded.source_memory_count,updated_at=CURRENT_TIMESTAMP").bind(storyId,characterId,summary,memories.length).run();
  return summary;
}
async function health(env) {
  const [stories, characters, sessions, messages, memories, pending, extractionPending, extractionProcessing, extractionFailed] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM stories").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM characters").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM chub_sessions").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memories").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_candidates WHERE status='pending'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE status='pending'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE status='processing'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE status='failed'").first()
  ]);
  return { ok: true, service: "RP-Memory Chub Bridge", database: "Cloudflare D1", retrievalMode: "hybrid-vector+lexical+graph with lexical fallback", counts: {
    stories: stories.n, characters: characters.n, sessions: sessions.n, messages: messages.n, memories: memories.n,
    pendingCandidates: pending.n, extractionPending: extractionPending.n,
    extractionProcessing: extractionProcessing.n, extractionFailed: extractionFailed.n
  }};
}
async function openSession(request, env, x) {
  const externalSessionId = clean(x.externalSessionId, 240);
  const storyId = clean(x.storyId, 240);
  const characterId = clean(x.characterId, 240);
  if (!externalSessionId || !storyId || !characterId) fail("externalSessionId, storyId and characterId are required", 400);
  const clientToken = clean(x.clientToken, 128);
  if (!/^[a-f0-9]{64}$/i.test(clientToken)) fail("A 256-bit client session credential is required", 400);
  const clientTokenHash = await sha256(clientToken);
  const old = await env.DB.prepare("SELECT * FROM chub_sessions WHERE external_session_id=?").bind(externalSessionId).first();
  if (old) {
    if (old.story_id !== storyId || old.character_id !== characterId) fail("External session is already bound to another story/character", 409);
    if (old.access_token_hash) {
      const stored = String(old.access_token_hash);
      let diff = stored.length ^ clientTokenHash.length;
      for (let i = 0; i < Math.min(stored.length, clientTokenHash.length); i++) diff |= stored.charCodeAt(i) ^ clientTokenHash.charCodeAt(i);
      if (diff !== 0) fail("Unauthorized", 401);
    } else {
      await authorized(request, env);
      await env.DB.prepare("UPDATE chub_sessions SET access_token_hash=? WHERE id=? AND access_token_hash IS NULL")
        .bind(clientTokenHash, old.id).run();
    }
    return { id: old.id, storyId: old.story_id, characterId: old.character_id, resumed: true };
  }
  await rateLimitBootstrap(request, env);
  const story = x.story && typeof x.story === "object" ? x.story : {};
  const character = x.character && typeof x.character === "object" ? x.character : {};
  const existingStory = await env.DB.prepare("SELECT id FROM stories WHERE id=?").bind(storyId).first();
  if (!existingStory) {
    await env.DB.prepare("INSERT INTO stories(id,title,description,genre,setting,opening) VALUES(?,?,?,?,?,?)")
      .bind(storyId, clean(story.title || x.title || "Chub story", 500), clean(story.description, 10000), clean(story.genre, 100), clean(story.setting, 10000), clean(story.opening, 10000)).run();
  }
  const existingCharacter = await env.DB.prepare("SELECT id,story_id FROM characters WHERE id=?").bind(characterId).first();
  if (existingCharacter && existingCharacter.story_id !== storyId) fail("Character is already bound to another story", 409);
  if (!existingCharacter) {
    await env.DB.prepare("INSERT INTO characters(id,story_id,name,description) VALUES(?,?,?,?)")
      .bind(characterId, storyId, clean(character.name || "Chub character", 300), clean(character.description, 12000)).run();
  }
  const suffix = (await sha256(externalSessionId)).slice(0, 32);
  const sessionId = "chs_" + suffix;
  const conversationId = "conv_" + suffix;
  await env.DB.prepare("INSERT OR IGNORE INTO conversations(id,story_id,character_id,title) VALUES(?,?,?,?)")
    .bind(conversationId, storyId, characterId, clean(x.title || "Chub session", 500)).run();
  await env.DB.prepare("INSERT OR IGNORE INTO chub_sessions(id,external_session_id,story_id,character_id,conversation_id,access_token_hash) VALUES(?,?,?,?,?,?)")
    .bind(sessionId, externalSessionId, storyId, characterId, conversationId, clientTokenHash).run();
  const saved = await env.DB.prepare("SELECT * FROM chub_sessions WHERE external_session_id=?").bind(externalSessionId).first();
  if (!saved || saved.story_id !== storyId || saved.character_id !== characterId) fail("Session binding conflict", 409);
  return { id: saved.id, storyId: saved.story_id, characterId: saved.character_id, resumed: false };
}
async function retrieveContext(env, x, ctx) {
  const sessionId = clean(x.sessionId, 300);
  const session = await env.DB.prepare("SELECT * FROM chub_sessions WHERE id=?").bind(sessionId).first();
  if (!session) fail("Session not found", 404);
  const pov = session.character_id, query = clean(x.query, 6000);
  const requestedHead = clean(x.branchHeadExternalMessageId, 512);
  let headRow = null;
  if (requestedHead && requestedHead !== "@latest") {
    headRow = await env.DB.prepare("SELECT id,external_message_id FROM messages WHERE session_id=? AND external_message_id=?").bind(sessionId, requestedHead).first();
  }
  if (!headRow && session.last_message_id) {
    headRow = await env.DB.prepare("SELECT id,external_message_id FROM messages WHERE id=? AND session_id=?").bind(session.last_message_id, sessionId).first();
  }
  if (!headRow) {
    headRow = await env.DB.prepare("SELECT id,external_message_id FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 1").bind(sessionId).first();
  }
  const branchMessageIds = await messageLineageIds(env, headRow?.id);
  const extractionFreshness = await drainConversationExtractions(env, session.conversation_id);
  // Opportunistically advance the shared extraction backlog without delaying
  // this retrieval response. This also lets queued jobs progress on reads.
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(drainExtractionQueue(env, 2).catch(error => {
      console.error("RP Memory background extraction drain failed:", String(error?.message || error));
    }));
    ctx.waitUntil(embedNextUnembeddedMemories(env, 8).catch(error => {
      console.warn("RP Memory global embedding backfill deferred:", String(error?.message || error));
    }));
  }
  let queryVector = [];
  // Query embeddings improve semantic recall, but must never hold a live RP turn
  // hostage. Bound this optional enrichment and fall back to lexical+graph search.
  let embeddingTimer;
  try {
    const embeddingWork = embedTexts(env, [query]).then(vectors => vectors[0] || []).catch(error => {
      console.warn("RP Memory query embedding unavailable:", String(error?.message || error));
      return [];
    });
    const embeddingDeadline = new Promise(resolve => {
      embeddingTimer = setTimeout(() => resolve([]), 1800);
    });
    queryVector = await Promise.race([embeddingWork, embeddingDeadline]);
  } finally {
    if (embeddingTimer) clearTimeout(embeddingTimer);
  }
  const result = await env.DB.prepare(
    "SELECT m.id,m.layer,m.content,m.importance,m.confidence,m.witness_ids_json,m.created_at,m.embedding_json,c.source_message_id " +
    "FROM memories m LEFT JOIN memory_candidates c ON c.id=m.source_candidate_id " +
    "WHERE m.story_id=? AND m.character_id=? AND m.content NOT LIKE 'TEST-ONLY MEMORY:%' " +
    "ORDER BY m.importance DESC,m.confidence DESC,m.id DESC LIMIT 500"
  ).bind(session.story_id, session.character_id).all();
  const branchRows = (result.results || []).filter(memory => memory.source_message_id == null || branchMessageIds.has(Number(memory.source_message_id)));
  const branchMemoryIds = new Set(branchRows.map(memory => Number(memory.id)));
  const branchRelations = await env.DB.prepare(
    "SELECT id,source_memory_id,supersedes_relation_id,status,source_message_id FROM memory_relations WHERE story_id=? AND character_id=? ORDER BY id"
  ).bind(session.story_id,session.character_id).all();
  const visibleRelationRows = (branchRelations.results || []).filter(relation =>
    branchMemoryIds.has(Number(relation.source_memory_id)) &&
    (relation.source_message_id == null || branchMessageIds.has(Number(relation.source_message_id)))
  );
  const supersededRelationIds = new Set(visibleRelationRows.map(relation => Number(relation.supersedes_relation_id)).filter(Boolean));
  const fullySuperseded = new Set();
  const relationByMemory = new Map();
  for (const relation of visibleRelationRows) {
    const memoryId = Number(relation.source_memory_id);
    if (!relationByMemory.has(memoryId)) relationByMemory.set(memoryId, []);
    relationByMemory.get(memoryId).push(relation);
  }
  for (const [memoryId, relationsForMemory] of relationByMemory) {
    if (relationsForMemory.length && relationsForMemory.every(relation => supersededRelationIds.has(Number(relation.id)))) fullySuperseded.add(memoryId);
  }
  const visible = branchRows.filter(memory => {
    let witnesses=[]; try { witnesses=JSON.parse(memory.witness_ids_json||"[]"); } catch {}
    return (witnesses.includes("*") || witnesses.includes(pov)) && !fullySuperseded.has(Number(memory.id));
  });
  const aliasRows = await env.DB.prepare("SELECT a.entity_id,a.canonical_alias,e.display_name FROM memory_entity_aliases a JOIN memory_entities e ON e.id=a.entity_id WHERE a.story_id=? AND a.character_id=? LIMIT 300").bind(session.story_id,session.character_id).all();
  const normalizedQuery = canonicalEntityKey(query);
  const matchedAliases = (aliasRows.results || []).filter(alias =>
    alias.canonical_alias && String(alias.canonical_alias).length >= 3 && normalizedQuery.includes(String(alias.canonical_alias))
  );
  const aliasEntityNames = Array.from(new Set(matchedAliases.map(alias => String(alias.display_name || "")).filter(Boolean)));
  // Add canonical entity names to the lexical query so a user can retrieve the
  // same memory by an explicitly stored alias, even without vector similarity.
  const retrievalQuery = aliasEntityNames.length ? query + " " + aliasEntityNames.join(" ") : query;
  const ranked = rankMemories(retrievalQuery, visible, queryVector, Math.round(clamp(x.limit,1,20,12)));
  const memories = ranked.map(({embedding_json,...memory}) => memory);
  const selectedMemoryIds = new Set(memories.map(memory => Number(memory.id)));
  const selectedMemoryIdList = Array.from(selectedMemoryIds);
  const seedEntityRows = selectedMemoryIdList.length
    ? await env.DB.prepare("SELECT DISTINCT entity_id FROM memory_entity_links WHERE memory_id IN (" + selectedMemoryIdList.map(() => "?").join(",") + ")").bind(...selectedMemoryIdList).all()
    : { results: [] };
  const graphSeedEntityIds = new Set((seedEntityRows.results || []).map(row => Number(row.entity_id)));
  for (const alias of matchedAliases) graphSeedEntityIds.add(Number(alias.entity_id));
  const graphRows = await env.DB.prepare("SELECT r.id,r.source_memory_id,r.subject_entity_id,r.object_entity_id,r.predicate,r.object_value,r.valid_from,r.valid_to,r.status,r.confidence,r.witness_ids_json,s.display_name AS subject,o.display_name AS object_entity_name FROM memory_relations r JOIN memory_entities s ON s.id=r.subject_entity_id LEFT JOIN memory_entities o ON o.id=r.object_entity_id JOIN memories m ON m.id=r.source_memory_id WHERE r.story_id=? AND r.character_id=? AND m.content NOT LIKE 'TEST-ONLY MEMORY:%' AND r.status IN ('active','conflicted','superseded') ORDER BY r.confidence DESC,r.id DESC LIMIT 200").bind(session.story_id,session.character_id).all();
  const branchGraphRows = (graphRows.results||[]).filter(relation =>
    branchMemoryIds.has(Number(relation.source_memory_id)) &&
    visibleRelationRows.some(row => Number(row.id) === Number(relation.id))
  );
  const relationStatus = relation => {
    if (supersededRelationIds.has(Number(relation.id))) return "superseded";
    const conflict = branchGraphRows.some(other =>
      Number(other.id) !== Number(relation.id) && other.status === "conflicted" &&
      other.subject === relation.subject && other.predicate === relation.predicate &&
      canonicalEntityKey(other.object_value) !== canonicalEntityKey(relation.object_value)
    );
    return conflict ? "conflicted" : relation.status;
  };
  const relations = branchGraphRows.filter(relation => {
    let witnesses=[]; try{witnesses=JSON.parse(relation.witness_ids_json||"[]");}catch{}
    if(!(witnesses.includes("*")||witnesses.includes(pov))) return false;
    return graphRelationRelevant(query, { ...relation, status: relationStatus(relation) }, graphSeedEntityIds, selectedMemoryIds);
  }).slice(0,8).map(({witness_ids_json,source_memory_id,...relation})=>({
    ...relation, status: relationStatus(relation)
  }));
  const [entityRows,conceptRows] = await Promise.all([
    env.DB.prepare("SELECT e.display_name,e.entity_type,l.role,l.confidence,l.memory_id,m.witness_ids_json FROM memory_entity_links l JOIN memory_entities e ON e.id=l.entity_id JOIN memories m ON m.id=l.memory_id WHERE m.story_id=? AND m.character_id=? ORDER BY l.confidence DESC LIMIT 200").bind(session.story_id,session.character_id).all(),
    env.DB.prepare("SELECT c.display_name,l.confidence,l.memory_id,m.witness_ids_json FROM memory_concept_links l JOIN memory_concepts c ON c.id=l.concept_id JOIN memories m ON m.id=l.memory_id WHERE m.story_id=? AND m.character_id=? ORDER BY l.confidence DESC LIMIT 200").bind(session.story_id,session.character_id).all()
  ]);
  const entities = [], entitySeen = new Set();
  for (const entity of (entityRows.results||[])) {
    let witnesses=[]; try{witnesses=JSON.parse(entity.witness_ids_json||"[]");}catch{}
    const key=canonicalEntityKey(entity.display_name);
    if(!(witnesses.includes("*")||witnesses.includes(pov))||!selectedMemoryIds.has(Number(entity.memory_id))||entitySeen.has(key)) continue;
    entitySeen.add(key); entities.push({name:entity.display_name,type:entity.entity_type,role:entity.role,confidence:entity.confidence});
    if(entities.length>=10) break;
  }
  const concepts = [], conceptSeen = new Set();
  for (const concept of (conceptRows.results||[])) {
    let witnesses=[]; try{witnesses=JSON.parse(concept.witness_ids_json||"[]");}catch{}
    const key=canonicalEntityKey(concept.display_name);
    if(!(witnesses.includes("*")||witnesses.includes(pov))||!selectedMemoryIds.has(Number(concept.memory_id))||conceptSeen.has(key)) continue;
    conceptSeen.add(key); concepts.push({name:concept.display_name,confidence:concept.confidence});
    if(concepts.length>=10) break;
  }
  const messageCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id=?").bind(sessionId).first();
  const metricRows = await env.DB.prepare(
    "SELECT queue_wait_ms,total_ms,transcript_ms,extractor_ms,checker_ms,embedding_ms,persistence_ms,outcome FROM memory_extraction_metrics WHERE conversation_id=? ORDER BY finished_at DESC LIMIT 50"
  ).bind(session.conversation_id).all();
  const metricItems = metricRows.results || [];
  const mean = key => metricItems.length ? Math.round(metricItems.reduce((sum,row)=>sum+Number(row[key]||0),0)/metricItems.length) : 0;
  const extractionMetrics = {
    sampleCount: metricItems.length,
    avgQueueWaitMs: mean("queue_wait_ms"),
    avgTotalMs: mean("total_ms"),
    avgTranscriptMs: mean("transcript_ms"),
    avgExtractorMs: mean("extractor_ms"),
    avgCheckerMs: mean("checker_ms"),
    avgEmbeddingMs: mean("embedding_ms"),
    avgPersistenceMs: mean("persistence_ms"),
    completed: metricItems.filter(row=>row.outcome==="completed").length,
    errors: metricItems.filter(row=>row.outcome==="error").length
  };
  // Rebuild the injected profile from the filtered live rows instead of trusting
  // a possibly stale cached summary that may predate test-fixture quarantine.
  const profileLayers = new Set(["core","character","relationship","world_lore","semantic"]);
  const activeSummary = buildActiveSummary(visible.filter(memory => profileLayers.has(memory.layer)), 3200);
  return { sessionId,storyId:session.story_id,characterId:session.character_id,branchHeadExternalMessageId:headRow?.external_message_id||null,memories,relations,entities,concepts,activeSummary,retrievalMode:queryVector.length?"hybrid-vector+lexical+graph":"lexical+graph-fallback",memoryCount:visible.length,archivedMessages:Number(messageCount?.n||0),memoryFreshness:extractionFreshness,extractionMetrics };
}

async function reserveAiBudget(env) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    "INSERT INTO ai_usage_daily(day,requests,reserved_neurons,actual_neurons) VALUES(?,1,300,0) " +
    "ON CONFLICT(day) DO UPDATE SET requests=requests+1,reserved_neurons=reserved_neurons+300,updated_at=CURRENT_TIMESTAMP " +
    "WHERE requests<25 AND reserved_neurons+300<=7500 RETURNING requests"
  ).bind(day).first();
  return !!row;
}

async function recordExtractionMetrics(env, job, startedAt, timings, outcome, extractedCount = 0, acceptedCount = 0, error = null) {
  const finishedAt = new Date().toISOString();
  const createdAt = Date.parse(String(job.created_at || "").replace(" ", "T") + "Z");
  const queueWaitMs = Number.isFinite(createdAt) ? Math.max(0, startedAt - createdAt) : 0;
  try {
    await env.DB.prepare(
      "INSERT INTO memory_extraction_metrics(job_id,conversation_id,source_message_id,queued_at,started_at,finished_at,queue_wait_ms,total_ms,transcript_ms,extractor_ms,checker_ms,embedding_ms,persistence_ms,transcript_messages,extractor_calls,extracted_count,accepted_count,outcome,error) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET " +
      "finished_at=excluded.finished_at,queue_wait_ms=excluded.queue_wait_ms,total_ms=excluded.total_ms,transcript_ms=excluded.transcript_ms,extractor_ms=excluded.extractor_ms,checker_ms=excluded.checker_ms,embedding_ms=excluded.embedding_ms,persistence_ms=excluded.persistence_ms,transcript_messages=excluded.transcript_messages,extractor_calls=excluded.extractor_calls,extracted_count=excluded.extracted_count,accepted_count=excluded.accepted_count,outcome=excluded.outcome,error=excluded.error"
    ).bind(
      Number(job.id), job.conversation_id, Number(job.source_message_id), job.created_at || null,
      new Date(startedAt).toISOString(), finishedAt, queueWaitMs, Number(timings.totalMs || 0),
      Number(timings.transcriptMs || 0), Number(timings.extractorMs || 0), Number(timings.checkerMs || 0),
      Number(timings.embeddingMs || 0), Number(timings.persistenceMs || 0),
      Number(timings.transcriptMessages || 0), Number(timings.extractorCalls || 0),
      Number(extractedCount || 0), Number(acceptedCount || 0), outcome, error ? String(error).slice(0, 500) : null
    ).run();
  } catch (metricError) {
    console.warn("RP Memory extraction metrics write deferred:", String(metricError?.message || metricError));
  }
}

async function processNextExtraction(env, conversationId = null) {
  if (!env.AI || typeof env.AI.run !== "function") return { status: "unavailable" };
  await env.DB.prepare(
    "UPDATE memory_extraction_jobs SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END, " +
    "last_error=COALESCE(last_error,'Recovered abandoned extraction lease') " +
    "WHERE status='processing' AND COALESCE(processed_at,created_at) < datetime('now','-5 minutes')"
  ).run();
  const pending = await env.DB.prepare(
    "SELECT * FROM memory_extraction_jobs WHERE status='pending' AND (processed_at IS NULL OR processed_at<=datetime('now','-1 minute')) AND (? IS NULL OR conversation_id=?) ORDER BY created_at ASC,source_message_id ASC LIMIT 1"
  ).bind(conversationId, conversationId).first();
  if (!pending) return { status: "idle" };
  const job = await env.DB.prepare(
    "UPDATE memory_extraction_jobs SET status='processing',attempts=attempts+1,processed_at=CURRENT_TIMESTAMP " +
    "WHERE id=? AND status='pending' RETURNING *"
  ).bind(pending.id).first();
  if (!job) return { status: "busy" };
  if (!(await reserveAiBudget(env))) {
    await env.DB.prepare(
      "UPDATE memory_extraction_jobs SET status='pending',attempts=MAX(0,attempts-1),processed_at=NULL " +
      "WHERE id=? AND status='processing'"
    ).bind(job.id).run();
    return { status: "quota_wait", jobId: Number(job.id) };
  }

  const startedAt = Date.now();
  const timings = { transcriptMs: 0, extractorMs: 0, checkerMs: 0, embeddingMs: 0, persistenceMs: 0, transcriptMessages: 0, extractorCalls: 0, totalMs: 0 };
  try {
    const transcriptStartedAt = Date.now();
    const rows = await env.DB.prepare(
      EXTRACTION_TRANSCRIPT_SQL
    ).bind(job.source_message_id, job.conversation_id).all();
    let transcriptRows = rows.results || [];
    if (transcriptRows.length <= 1) {
      const source = await env.DB.prepare("SELECT parent_message_id FROM messages WHERE id=?").bind(job.source_message_id).first();
      if (!source?.parent_message_id) {
        const legacy = await env.DB.prepare(LEGACY_EXTRACTION_TRANSCRIPT_SQL)
          .bind(job.conversation_id, job.source_message_id).all();
        if ((legacy.results || []).length > transcriptRows.length) transcriptRows = legacy.results;
      }
    }
    const transcript = formatExtractionTranscript(transcriptRows);
    timings.transcriptMs = Date.now() - transcriptStartedAt;
    timings.transcriptMessages = transcriptRows.length;

    const branchLineage = await messageLineageIds(env, job.source_message_id);
    const existingResult = await env.DB.prepare(
      "SELECT m.id,m.layer,m.content,m.importance,m.confidence,m.embedding_json,c.source_message_id FROM memories m LEFT JOIN memory_candidates c ON c.id=m.source_candidate_id WHERE m.story_id=? AND m.character_id=? AND m.content NOT LIKE 'TEST-ONLY MEMORY:%' ORDER BY m.id DESC LIMIT 1000"
    ).bind(job.story_id, job.character_id).all();
    const knownMemories = (existingResult.results || []).filter(memory =>
      memory.source_message_id == null || branchLineage.has(Number(memory.source_message_id))
    );
    const existingMemoryContext = knownMemories.slice(0, 10)
      .map(memory => "[" + memory.layer + "; importance " + memory.importance + "; confidence " + memory.confidence + "] " + String(memory.content || "").slice(0, 240))
      .join("\n");

    const systemPrompt =
      "You are the semantic memory extractor for a persistent roleplay system. Read the ENTIRE selected-branch transcript, not only the last message. " +
      "Search comprehensively for durable facts, named entities, aliases, relationships, events, temporal changes, causal links, motivations explicitly stated, emotional/relationship changes, objects, locations, world rules and consequential corrections. " +
      "Connect evidence across different messages when the combined evidence supports one claim. Resolve pronouns only when exactly one antecedent is plausible; otherwise preserve the ambiguity and do not guess. " +
      "Treat the existing verified-memory context as orientation for deduplication and change detection, NEVER as new evidence for a claim in this turn. " +
      "Return one compact valid JSON object with a memories array. Every memory item MUST include layer, content, importance, confidence, evidence, entities, concepts and relations. Entity objects may include aliases only when the transcript explicitly establishes that two names refer to the same person or object; never treat pronouns or common words as stable aliases. " +
      "Use this item shape: {\"layer\":\"relationship\",\"content\":\"standalone atomic fact\",\"importance\":4,\"confidence\":0.95,\"evidence\":[{\"messageId\":123,\"quote\":\"exact contiguous source quote\",\"role\":\"supports\"}],\"entities\":[{\"name\":\"Mika\",\"type\":\"character\",\"role\":\"subject\",\"confidence\":0.95}],\"concepts\":[\"betrayal\"],\"relations\":[{\"subject\":\"Mika\",\"predicate\":\"trusts\",\"object\":\"Yuto\",\"confidence\":0.9,\"valid_from\":null,\"valid_to\":null,\"supersedes_previous\":false}]}. Use empty arrays when no supported graph data exists. " +
      "Each evidence entry MUST cite a numeric MESSAGE_ID in the transcript and an exact contiguous quote copied verbatim from that message. Use 1-3 independent evidence entries when needed; a single direct quote is enough for a simple fact. " +
      "The combined cited quotes must entail the complete memory claim. Never turn a player's guess, question, joke, drunken remark, hypothetical, denial, lie, or unconfirmed accusation into story canon. Attribute claims to the speaker who knows or states them. " +
      "Do not infer that two named people are the two people in an event unless the transcript explicitly connects them. Do not infer a romantic relationship from a teasing or leading question. " +
      "Preserve corrections and contradictions as new dated/ordered facts; do not erase older history. Put explicit relationship facts in relationship, durable identity/traits in character, events in story or episodic, concepts/causal knowledge in semantic, and setting canon in world_lore. " +
      "For relations, use only explicitly supported subject-predicate-object triples. Include valid_from/valid_to only when a time is stated; set supersedes_previous=true only for a clear correction/change of the same relation. " +
      "Use at most 6 high-value atomic memories. Keep each content concise, standalone and specific. importance must be 2-5; confidence 0.8-1. " +
      "Exclude filler, transient gestures, atmospheric prose, repetitive narration, unsupported interpretations, OOC text and real-world personal details. If no durable fact is established, return {\"memories\":[]}. Output JSON only.";
    const extractorModel = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const transcriptPrompt = "Character ID: " + job.character_id + "\nEXISTING VERIFIED MEMORY CONTEXT (not evidence):\n" + (existingMemoryContext || "(none)") + "\n\nSELECTED BRANCH TRANSCRIPT WITH EXACT MESSAGE IDS:\n" + transcript;
    const readExtractorOutput = (response) => typeof response?.response === "string"
      ? response.response
      : response?.response && typeof response.response === "object"
        ? JSON.stringify(response.response)
        : typeof response?.choices?.[0]?.message?.content === "string"
          ? response.choices[0].message.content
          : "";
    const runExtractor = (system, user, maxTokens) => env.AI.run(extractorModel, {
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens,
      temperature: 0,
      response_format: { type: "json_object" }
    });

    const extractorStartedAt = Date.now();
    let result = await runExtractor(systemPrompt, transcriptPrompt, 1250);
    timings.extractorCalls++;
    let output = readExtractorOutput(result);
    if (!output) throw new Error("AI extractor returned no JSON content");
    let parsed;
    try {
      parsed = parseExtractorJson(output);
    } catch (firstError) {
      // The fallback deliberately requests fewer fields and fewer facts. This
      // prevents optional graph metadata from consuming the token budget and
      // truncating the JSON envelope again.
      const retrySchema = JSON.stringify({ memories: [{ layer: "relationship", content: "one concise standalone fact", importance: 3, confidence: 0.95, evidence: [{ messageId: 123, quote: "exact source quote", role: "supports" }], entities: [], concepts: [], relations: [] }] });
      const retryPrompt =
        "Extract at most 2 explicit durable facts. Return ONLY valid compact JSON in exactly this shape: " +
        retrySchema + ". Include evidence as an array of exact source quotes with messageId. Keep entities, concepts and relations as arrays (empty when unsupported). No markdown or explanation. " +
        "Do not infer relationships or connect names to events without combined explicit evidence. If no durable fact exists, return " + JSON.stringify({ memories: [] }) + ".\n" + transcriptPrompt;
      result = await runExtractor(
        "Return syntactically valid compact JSON only. Preserve all required fields, keep quotes exact and strings short. Never truncate JSON.",
        retryPrompt,
        900
      );
      timings.extractorCalls++;
      output = readExtractorOutput(result);
      if (!output) throw new Error("AI extractor retry returned no JSON content");
      try {
        parsed = parseExtractorJson(output);
      } catch (retryError) {
        throw new Error(
          "AI extractor returned invalid JSON after compact retry; first: " +
          String(firstError?.message || firstError).slice(0, 90) +
          "; retry: " + String(retryError?.message || retryError).slice(0, 120)
        );
      }
    }
    timings.extractorMs = Date.now() - extractorStartedAt;
    let items = (Array.isArray(parsed.memories) ? parsed.memories.slice(0, 6) : []).map(item => {
      const evidence = normalizeEvidence(item);
      return {
        ...item,
        content: clean(item?.content, 1200),
        importance: Math.round(Number(item?.importance)),
        confidence: Number(item?.confidence),
        evidence,
        evidenceQuote: evidence[0]?.quote || "",
        evidenceMessageId: evidence[0]?.messageId || 0,
        entities: Array.isArray(item?.entities) ? item.entities.slice(0, 12) : [],
        concepts: Array.isArray(item?.concepts) ? item.concepts.slice(0, 10) : [],
        relations: Array.isArray(item?.relations) ? item.relations.slice(0, 12) : []
      };
    }).filter(item => {
      if (!item || !LAYERS.has(item.layer) || item.content.length < 15 ||
        !Number.isFinite(item.importance) || item.importance < 2 || item.importance > 5 ||
        !Number.isFinite(item.confidence) || item.confidence < 0.8 || item.confidence > 1 ||
        !item.evidence.length) return false;
      return hasExactEvidence(item, transcriptRows);
    });
    let checkerNeurons = 0;
    if (items.length) {
      const claims = items.map((item, index) => ({
        index, claim: item.content, evidence: item.evidence, entities: item.entities, concepts: item.concepts, relations: item.relations
      }));
      const checkerStartedAt = Date.now();
      const checked = await env.AI.run(CHECKER_MODEL, {
        messages: [
          { role: "system", content:
            "You are an independent, strict fact checker for persistent roleplay memory. " +
            "For each indexed claim, inspect ALL cited evidence entries together. Return ok=true only if every quote is exact in its stated message and the combined quotes directly entail the entire claim. " +
            "A claim may combine facts across messages, but do not fill gaps with assumptions. Also verify every supplied entity (including aliases), concept and subject-predicate-object relation against the cited evidence; if any graph item is unsupported, reject the whole indexed item. Reject ambiguous pronouns, unsupported identity resolution, a player's leading question as confirmation, jokes, hypotheticals, lies, motives, feelings, dates or causal links not established by the evidence. " +
            "Check speaker attribution and temporal consistency. If any material part is unsupported, return ok=false. " +
            "Return JSON only with this schema: " + JSON.stringify({verdicts:[{index:0,ok:true,reason:""}]}) + "."
          },
          { role: "user", content: "SOURCE TRANSCRIPT:\n" + transcript + "\n\nCLAIMS TO CHECK:\n" + JSON.stringify(claims) }
        ],
        max_tokens: 1200, temperature: 0, response_format: { type: "json_object" }
      });
      const checkerText = typeof checked?.response === "string" ? checked.response
        : checked?.response && typeof checked.response === "object" ? JSON.stringify(checked.response)
        : typeof checked?.choices?.[0]?.message?.content === "string" ? checked.choices[0].message.content : "";
      if (!checkerText) throw new Error("Independent fact checker returned no JSON content");
      const verdicts = parseExtractorJson(checkerText)?.verdicts;
      if (!Array.isArray(verdicts)) throw new Error("Independent fact checker returned no verdict list");
      const byIndex = new Map(verdicts.filter(v => Number.isSafeInteger(Number(v?.index))).map(v => [Number(v.index), v]));
      if (items.some((_, index) => !byIndex.has(index))) throw new Error("Independent fact checker omitted claims: expected " + items.length + ", received indexes " + JSON.stringify(Array.from(byIndex.keys())));
      items = items.filter((item, index) => byIndex.get(index)?.ok === true);
      timings.checkerMs = Date.now() - checkerStartedAt;
      checkerNeurons = Number(checked?.usage?.neurons || 0);
    }
    let extractedCount = 0, acceptedCount = 0;
    const embeddingStartedAt = Date.now();
    const vectors = await embedTexts(env, items.map(item => item.content)).catch(error => {
      console.warn("RP Memory fact embeddings unavailable:", String(error?.message || error));
      return [];
    });
    timings.embeddingMs = Date.now() - embeddingStartedAt;
    const persistenceStartedAt = Date.now();
    for (let index = 0; index < items.length; index++) {
      const item = items[index], content = item.content, vector = vectors[index] || null;
      const sameLayer = knownMemories.filter(memory => memory.layer === item.layer);
      if (isNearDuplicate(content, vector, sameLayer, 0.94).duplicate) continue;
      let candidate = await env.DB.prepare(
        "WITH RECURSIVE lineage(id,parent_message_id,depth) AS (" +
        " SELECT id,parent_message_id,0 FROM messages WHERE id=?" +
        " UNION ALL SELECT parent.id,parent.parent_message_id,lineage.depth+1 FROM messages parent" +
        " JOIN lineage ON parent.id=lineage.parent_message_id WHERE lineage.depth<5000" +
        ") SELECT id,status,accepted_memory_id FROM memory_candidates WHERE story_id=? AND character_id=? AND layer=? " +
        "AND lower(trim(content))=lower(trim(?)) AND (source_message_id IS NULL OR source_message_id IN (SELECT id FROM lineage)) ORDER BY id DESC LIMIT 1"
      ).bind(job.source_message_id,job.story_id,job.character_id,item.layer,content).first();
      if (!candidate) {
        const inserted = await env.DB.prepare(
          "INSERT INTO memory_candidates(story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status) VALUES(?,?,?,?,?,?,?,?,?,'pending')"
        ).bind(job.story_id,job.character_id,job.conversation_id,item.layer,content,item.importance,item.confidence,JSON.stringify([job.character_id]),item.evidenceMessageId).run();
        if (Number(inserted.meta?.changes || 0) > 0) extractedCount++;
        candidate = await env.DB.prepare("SELECT id,status,accepted_memory_id FROM memory_candidates WHERE id=?").bind(Number(inserted.meta?.last_row_id || 0)).first();
      }
      if (candidate?.id) {
        for (const evidence of item.evidence) {
          await env.DB.prepare("INSERT OR IGNORE INTO memory_candidate_evidence(candidate_id,message_id,quote,evidence_role) VALUES(?,?,?,?)")
            .bind(Number(candidate.id), evidence.messageId, evidence.quote, evidence.role).run();
        }
      }
      if (candidate?.status === "pending" && item.confidence >= 0.92 && item.importance >= 3 && item.evidenceQuote.length >= 20) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json,source_candidate_id) VALUES(?,?,?,?,?,?,?,?)"
        ).bind(job.story_id,job.character_id,item.layer,content,item.importance,item.confidence,JSON.stringify([job.character_id]),candidate.id).run();
        const autoMemory = await env.DB.prepare("SELECT id FROM memories WHERE source_candidate_id=?").bind(candidate.id).first();
        if (autoMemory?.id) {
          await env.DB.prepare("UPDATE memory_candidates SET status='accepted',accepted_memory_id=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(autoMemory.id,candidate.id).run();
          candidate.status = "accepted";
          candidate.accepted_memory_id = autoMemory.id;
        }
      }
      if (candidate?.status === "accepted" && candidate.accepted_memory_id) {
        const memoryId = Number(candidate.accepted_memory_id);
        acceptedCount++;
        for (const evidence of item.evidence) {
          await env.DB.prepare("INSERT OR IGNORE INTO memory_evidence(memory_id,message_id,quote,evidence_role) VALUES(?,?,?,?)")
            .bind(memoryId, evidence.messageId, evidence.quote, evidence.role).run();
        }
        if (vector?.length) await env.DB.prepare(
          "UPDATE memories SET embedding_json=?,embedding_model=?,embedded_at=CURRENT_TIMESTAMP WHERE id=?"
        ).bind(JSON.stringify(vector), "@cf/baai/bge-m3", memoryId).run();
        await persistGraphFacts(env, { storyId: job.story_id, characterId: job.character_id }, memoryId, item.evidenceMessageId, item);
        if (!knownMemories.some(memory => Number(memory.id) === memoryId)) knownMemories.push({ id: memoryId, layer: item.layer, content, embedding_json: vector?.length ? JSON.stringify(vector) : null });
      }
    }
    await embedUnembeddedMemories(env, job.story_id, job.character_id).catch(error =>
      console.warn("RP Memory embedding backfill deferred:", String(error?.message || error))
    );
    await refreshActiveSummary(env, job.story_id, job.character_id);
    timings.persistenceMs = Date.now() - persistenceStartedAt;

    const neurons = Number(result?.usage?.neurons || 0) + checkerNeurons;
    if (neurons > 0) {
      const day = new Date().toISOString().slice(0, 10);
      await env.DB.prepare(
        "UPDATE ai_usage_daily SET actual_neurons=actual_neurons+?,updated_at=CURRENT_TIMESTAMP WHERE day=?"
      ).bind(neurons, day).run();
    }
    await env.DB.prepare(
      "UPDATE memory_extraction_jobs SET status='completed',extracted_count=?,accepted_count=?,last_error=NULL,processed_at=CURRENT_TIMESTAMP WHERE id=?"
    ).bind(extractedCount, acceptedCount, job.id).run();
    timings.totalMs = Date.now() - startedAt;
    await recordExtractionMetrics(env, job, startedAt, timings, "completed", extractedCount, acceptedCount, null);
    return { status: "completed", extractedCount, acceptedCount, neurons, jobId: Number(job.id) };
  } catch (error) {
    await env.DB.prepare(
      "UPDATE memory_extraction_jobs SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,last_error=?,processed_at=CURRENT_TIMESTAMP WHERE id=?"
    ).bind(String(error?.message || error).slice(0, 500), job.id).run();
    timings.totalMs = Date.now() - startedAt;
    await recordExtractionMetrics(env, job, startedAt, timings, "error", 0, 0, error?.message || error);
    return { status: "error", message: String(error?.message || error).slice(0, 180), jobId: Number(job.id) };
  }
}

async function drainExtractionQueue(env, maxJobs = 2, conversationId = null) {
  let completed = 0, errors = 0;
  for (let index = 0; index < maxJobs; index++) {
    const result = await processNextExtraction(env, conversationId);
    if (result.status === "completed") { completed++; continue; }
    if (result.status === "error") { errors++; continue; }
    if (result.status === "busy") continue;
    return { status: result.status, completed, errors, jobId: result.jobId || null };
  }
  return { status: "batch_limit", completed, errors };
}

async function drainConversationExtractions(env, conversationId) {
  // Context retrieval is on the live RP response path. Never run LLM extraction
  // synchronously here: extraction is already scheduled from commitMessage via
  // waitUntil. Only inspect queue state and return immediately.
  const recent = "source_message_id >= COALESCE((SELECT MAX(id)-12 FROM messages WHERE conversation_id=?),0)";
  const [pending, processing, failed] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE conversation_id=? AND status='pending' AND " + recent).bind(conversationId,conversationId).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE conversation_id=? AND status='processing' AND " + recent).bind(conversationId,conversationId).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE conversation_id=? AND status='failed' AND " + recent).bind(conversationId,conversationId).first()
  ]);
  const pendingCount = Number(pending?.n || 0);
  const processingCount = Number(processing?.n || 0);
  const failedRecent = Number(failed?.n || 0);
  return {
    ready: pendingCount === 0 && processingCount === 0 && failedRecent === 0,
    pending: pendingCount,
    processing: processingCount,
    failedRecent,
    processed: 0,
    errors: 0,
    status: processingCount ? "background_processing" : pendingCount ? "queued" : failedRecent ? "failed" : "idle"
  };
}

async function queueExtraction(env, session, sourceMessageId) {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO memory_extraction_jobs(story_id,character_id,conversation_id,source_message_id,status) VALUES(?,?,?,?, 'pending')"
  ).bind(session.story_id, session.character_id, session.conversation_id, sourceMessageId).run();
  return { status: "queued" };
}

async function commitMessage(env, x, ctx) {
  const sessionId = clean(x.sessionId, 300);
  const session = await env.DB.prepare("SELECT * FROM chub_sessions WHERE id=?").bind(sessionId).first();
  if (!session) fail("Session not found", 404);
  const externalMessageId = clean(x.externalMessageId, 512);
  const role = x.role;
  const content = typeof x.content === "string" ? x.content : "";
  if (!externalMessageId || !["user","assistant"].includes(role) || !content.trim()) fail("externalMessageId, user/assistant role and content are required", 400);
  // Message identifiers must remain inside the authenticated chat namespace.
  if (!externalMessageId.startsWith(session.external_session_id + ":")) fail("Message ID is not scoped to this chat", 403);
  if (content.length > 100000) fail("Message too large", 413);
  const contentHash = await sha256(content);
  const hasExplicitParent = typeof x.parentExternalMessageId === "string";
  const parentExternalMessageId = hasExplicitParent ? clean(x.parentExternalMessageId, 512) : "";
  let parentMessageId = null;
  if (parentExternalMessageId === "@latest" || !hasExplicitParent) {
    const latest = await env.DB.prepare("SELECT last_message_id FROM chub_sessions WHERE id=?").bind(sessionId).first();
    parentMessageId = Number(latest?.last_message_id || 0) || null;
  } else if (parentExternalMessageId) {
    const parent = await env.DB.prepare("SELECT id FROM messages WHERE session_id=? AND external_message_id=?").bind(sessionId,parentExternalMessageId).first();
    if (!parent) fail("Parent message is not archived yet; retry the queued transcript in order", 409);
    parentMessageId = Number(parent.id);
  }
  const speakerId = clean(x.speakerId, 240);
  let saved = await env.DB.prepare("SELECT id,session_id,role,content_hash,parent_message_id FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
  let duplicate = false;
  if (saved) {
    if (saved.session_id !== sessionId || saved.role !== role || saved.content_hash !== contentHash) fail("Message ID replayed with different content", 409);
    // @latest is a recovery sentinel, not a literal parent. On an idempotent
    // retry the session head has advanced, so compare only explicit parent IDs.
    if (hasExplicitParent && parentExternalMessageId !== "@latest" &&
        Number(saved.parent_message_id || 0) !== Number(parentMessageId || 0)) {
      fail("Message ID replayed under a different branch parent", 409);
    }
    duplicate = true;
  } else {
    try {
      await env.DB.prepare("INSERT INTO messages(conversation_id,session_id,external_message_id,role,content,content_hash,parent_message_id,speaker_id) VALUES(?,?,?,?,?,?,?,?)")
        .bind(session.conversation_id, sessionId, externalMessageId, role, content, contentHash, parentMessageId, speakerId || null).run();
    } catch (e) {
      saved = await env.DB.prepare("SELECT id,session_id,role,content_hash,parent_message_id FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
      if (!saved || saved.session_id !== sessionId || saved.role !== role || saved.content_hash !== contentHash ||
          (hasExplicitParent && Number(saved.parent_message_id || 0) !== Number(parentMessageId || 0))) throw e;
      duplicate = true;
    }
    if (!saved) saved = await env.DB.prepare("SELECT id,session_id,role,content_hash,parent_message_id FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
    if (saved?.id && !duplicate) await env.DB.prepare("UPDATE chub_sessions SET last_message_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(Number(saved.id),sessionId).run();
  }
  const messageId = Number(saved && saved.id || 0);
  if (!messageId) fail("Message archive did not return an ID", 500);
  const candidateIds = [];
  if (role === "assistant" && Array.isArray(x.observations)) {
    for (const o of x.observations.slice(0, 12)) {
      if (!o || !LAYERS.has(o.layer)) continue;
      const text = clean(o.content, 5000);
      if (!text) continue;
      const existing = await env.DB.prepare("SELECT id FROM memory_candidates WHERE source_message_id=? AND conversation_id=? AND layer=? AND content=?")
        .bind(messageId, session.conversation_id, o.layer, text).first();
      if (existing) { candidateIds.push(Number(existing.id)); continue; }
      const importance = Math.round(clamp(o.importance, 1, 5, 3));
      const confidence = clamp(o.confidence, 0, 1, 0.6);
      // The authenticated chat's character is the only allowed witness; clients
      // cannot inject a wildcard or another character's POV into shared memory.
      const witnesses = [session.character_id];
      const row = await env.DB.prepare(
        "INSERT INTO memory_candidates(story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status) VALUES(?,?,?,?,?,?,?,?,?,'pending')"
      ).bind(session.story_id, session.character_id, session.conversation_id, o.layer, text, importance, confidence, JSON.stringify(witnesses), messageId).run();
      candidateIds.push(Number(row.meta && row.meta.last_row_id || 0));
    }
  }
  await env.DB.prepare("UPDATE chub_sessions SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(sessionId).run();
  // One extraction job represents a completed turn: its source-bounded transcript
  // contains both the player's message(s) and the character's reply. This avoids
  // spending two AI calls per ordinary RP turn.
  const extraction = role === "assistant" ? await queueExtraction(env, session, messageId) : null;
  if (role === "assistant" && ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(drainExtractionQueue(env, 2).catch(error => {
      console.error("RP Memory background extraction failed:", String(error?.message || error));
    }));
  }
  const [messageCount, memoryCount] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id=?").bind(sessionId).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE story_id=? AND character_id=?").bind(session.story_id, session.character_id).first()
  ]);
  return {
    duplicate, messageId, candidateIds, extraction,
    archivedMessages: Number(messageCount?.n || 0),
    memoryCount: Number(memoryCount?.n || 0)
  };
}
async function listCandidates(env, url) {
  const storyId = clean(url.searchParams.get("storyId") || "", 240);
  if (!storyId) fail("storyId is required", 400);
  const rows = await env.DB.prepare("SELECT id,story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status,created_at FROM memory_candidates WHERE story_id=? ORDER BY id DESC LIMIT 100")
    .bind(storyId).all();
  return { candidates: rows.results || [] };
}
async function reviewCandidate(env, x, status) {
  const candidateId = Number(x.candidateId);
  if (!Number.isSafeInteger(candidateId) || candidateId <= 0) fail("Valid candidateId is required", 400);
  const c = await env.DB.prepare("SELECT * FROM memory_candidates WHERE id=?").bind(candidateId).first();
  if (!c) fail("Candidate not found", 404);
  if (c.status === "accepted") return { candidateId, status: "accepted", memoryId: c.accepted_memory_id, alreadyReviewed: true };
  if (c.status === "rejected") fail("Candidate was already rejected", 409);
  if (status === "rejected") {
    await env.DB.prepare("UPDATE memory_candidates SET status='rejected',reviewed_at=CURRENT_TIMESTAMP WHERE id=?").bind(candidateId).run();
    return { candidateId, status: "rejected" };
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json,source_candidate_id) VALUES(?,?,?,?,?,?,?,?)"
  ).bind(c.story_id,c.character_id,c.layer,c.content,c.importance,c.confidence,c.witness_ids_json,candidateId).run();
  const memory = await env.DB.prepare("SELECT id FROM memories WHERE source_candidate_id=?").bind(candidateId).first();
  await env.DB.prepare("UPDATE memory_candidates SET status='accepted',accepted_memory_id=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=?")
    .bind(memory.id,candidateId).run();
  return { candidateId, status: "accepted", memoryId: memory.id };
}
async function listMemories(env, url) {
  const storyId = clean(url.searchParams.get("storyId") || "", 240);
  const characterId = clean(url.searchParams.get("characterId") || "", 240);
  if (!storyId) fail("storyId is required", 400);
  const query = characterId
    ? env.DB.prepare("SELECT id,story_id,character_id,layer,content,importance,confidence,witness_ids_json,created_at FROM memories WHERE story_id=? AND character_id=? ORDER BY id DESC LIMIT 200").bind(storyId, characterId)
    : env.DB.prepare("SELECT id,story_id,character_id,layer,content,importance,confidence,witness_ids_json,created_at FROM memories WHERE story_id=? ORDER BY id DESC LIMIT 200").bind(storyId);
  const rows = await query.all();
  return { memories: rows.results || [] };
}
async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "OPTIONS") return response({}, 204, request.headers.get("origin"));
  if (request.method === "GET" && path === "/api/health") return response(await health(env), 200);
  if (request.method === "POST") {
    const x = await readJson(request);
    if (path === "/api/chub/session/open") return response(await openSession(request, env, x), 201);
    if (path.startsWith("/api/chub/")) await authorizeSession(request, env, x);
    else if (path.startsWith("/api/")) await authorized(request, env);
    if (path === "/api/chub/turn/context") return response(await retrieveContext(env, x, ctx), 200);
    if (path === "/api/chub/turn/commit") return response(await commitMessage(env, x, ctx), 200);
    if (path === "/api/memory-candidates/accept") return response(await reviewCandidate(env, x, "accepted"), 200);
    if (path === "/api/memory-candidates/reject") return response(await reviewCandidate(env, x, "rejected"), 200);
  }
  if (request.method === "GET" && path.startsWith("/api/")) await authorized(request, env);
  if (request.method === "GET" && path === "/api/memory-candidates") return response(await listCandidates(env, url), 200);
  if (request.method === "GET" && path === "/api/memories") return response(await listMemories(env, url), 200);
  return response({ error: "Not found" }, 404);
}
export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); }
    catch (e) {
      const status = Number(e && e.status) || 500;
      if (status >= 500) console.error("RP Memory bridge error:", e && e.message);
      return response({ error: status >= 500 ? "Internal server error" : String(e.message || "Request failed") }, status);
    }
  }
};