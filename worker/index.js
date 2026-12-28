"use strict";

const LAYERS = new Set(["core","character","relationship","story","semantic","episodic","world_lore"]);
const MAX_BODY = 1024 * 1024;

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
  return new Response(code === 204 ? null : JSON.stringify(data), { status: code, headers });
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
  return { ok: true, service: "RP-Memory Chub Bridge", database: "Cloudflare D1", retrievalMode: "lexical", counts: {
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
async function retrieveContext(env, x) {
  const sessionId = clean(x.sessionId, 300);
  const session = await env.DB.prepare("SELECT * FROM chub_sessions WHERE id=?").bind(sessionId).first();
  if (!session) fail("Session not found", 404);
  const pov = session.character_id; // The remote session is already bound to this chat/character.
  const tokens = queryTokens(x.query);
  const result = await env.DB.prepare(
    "SELECT id,layer,content,importance,confidence,witness_ids_json,created_at FROM memories WHERE story_id=? AND character_id=? ORDER BY importance DESC, confidence DESC, id DESC LIMIT 200"
  ).bind(session.story_id, session.character_id).all();
  const ranked = (result.results || []).filter(m => {
    let witnesses = [];
    try { witnesses = JSON.parse(m.witness_ids_json || "[]"); } catch {}
    return witnesses.includes("*") || witnesses.includes(pov);
  }).map(m => {
    const content = String(m.content || "").toLocaleLowerCase();
    const hits = tokens.reduce((n, token) => n + (content.includes(token) ? 1 : 0), 0);
    const score = (hits * 2) + (Number(m.importance) * 0.25) + (Number(m.confidence) * 0.25);
    return { id: m.id, layer: m.layer, content: m.content, confidence: m.confidence, importance: m.importance, score, lexicalScore: hits, semanticScore: 0 };
  }).filter(m => tokens.length === 0 || m.lexicalScore > 0)
    .sort((a,b) => b.score - a.score || b.id - a.id)
    .slice(0, Math.round(clamp(x.limit, 1, 20, 12)));
  const [memoryCount, messageCount] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM memories WHERE story_id=? AND character_id=?").bind(session.story_id, session.character_id).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id=?").bind(sessionId).first()
  ]);
  return {
    sessionId, storyId: session.story_id, characterId: session.character_id,
    memories: ranked, retrievalMode: "lexical-fallback",
    memoryCount: Number(memoryCount?.n || 0),
    archivedMessages: Number(messageCount?.n || 0)
  };
}

async function reserveAiBudget(env) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    "INSERT INTO ai_usage_daily(day,requests,reserved_neurons,actual_neurons) VALUES(?,1,160,0) " +
    "ON CONFLICT(day) DO UPDATE SET requests=requests+1,reserved_neurons=reserved_neurons+160,updated_at=CURRENT_TIMESTAMP " +
    "WHERE requests<30 AND reserved_neurons+160<=4800 RETURNING requests"
  ).bind(day).first();
  return !!row;
}

async function processNextExtraction(env) {
  if (!env.AI || typeof env.AI.run !== "function") return { status: "unavailable" };
  // Recover jobs abandoned by a terminated Worker invocation.
  await env.DB.prepare(
    "UPDATE memory_extraction_jobs SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END, " +
    "last_error=COALESCE(last_error,'Recovered abandoned extraction lease') " +
    "WHERE status='processing' AND COALESCE(processed_at,created_at) < datetime('now','-5 minutes')"
  ).run();
  const pending = await env.DB.prepare(
    "SELECT * FROM memory_extraction_jobs WHERE status='pending' ORDER BY id ASC LIMIT 1"
  ).first();
  if (!pending) return { status: "idle" };
  // Claim before reserving quota so concurrent requests cannot waste the daily allowance.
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
    return { status: "quota_wait" };
  }

  try {
    const rows = await env.DB.prepare(
      "SELECT role,content FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 8"
    ).bind(job.conversation_id).all();
    const transcript = (rows.results || []).reverse().map(row =>
      (row.role === "assistant" ? "CHARACTER" : "PLAYER") + ": " + String(row.content || "").slice(0, 1200)
    ).join("\n").slice(-2500);

    const systemPrompt =
      "You are the structured long-term memory extractor for an ongoing roleplay. " +
      "Analyze the supplied recent transcript and extract only useful, durable, explicitly established facts. " +
      "Return ONLY valid JSON with this exact top-level shape: {\"memories\":[{\"layer\":\"core|character|relationship|story|semantic|episodic|world_lore\",\"content\":\"one standalone factual sentence\",\"importance\":2,\"confidence\":0.9}]}. " +
      "Extract up to 6 atomic facts. Preserve exact names, roles, chronology, causes, promises, commitments, relationship changes, stable traits/preferences, character identity, consequential events and world canon. " +
      "Do not store greetings, filler, transient gestures/actions, atmospheric narration, repeated paraphrases, guesses, hypotheticals, unconfirmed claims, or details that have no future story value. " +
      "Do not turn a character's stated intention into a guaranteed future fact; phrase it as what they said or promised. " +
      "Distinguish the player from the character. Treat explicit OOC/meta text and real-world personal details as out of story and do not extract them. " +
      "A fact should be understandable months later without the transcript. Prefer precise, contextual facts over generic summaries. " +
      "Use importance 2 for stable preferences or supporting facts, 3 for meaningful continuity, 4 for major identity/relationship/story facts, and 5 for critical canon or turning points. " +
      "Use confidence 0.8-1 only when directly supported; otherwise omit. If nothing genuinely useful is established, return {\"memories\":[]}. No markdown.";
    const result = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: "Character ID: " + job.character_id + "\nRecent transcript:\n" + transcript }
      ],
      max_tokens: 350,
      temperature: 0.1,
      response_format: { type: "json_object" }
    });
    const output = typeof result?.response === "string"
      ? result.response
      : result?.response && typeof result.response === "object"
        ? JSON.stringify(result.response)
        : typeof result?.choices?.[0]?.message?.content === "string"
          ? result.choices[0].message.content
          : "";
    if (!output) throw new Error("AI extractor returned no JSON content");
    const parsed = JSON.parse(output);
    const items = Array.isArray(parsed.memories) ? parsed.memories.slice(0, 6) : [];
    let extractedCount = 0;
    let acceptedCount = 0;

    for (const item of items) {
      if (!item || !LAYERS.has(item.layer)) continue;
      const content = clean(item.content, 1200);
      const importance = Math.round(Number(item.importance));
      const confidence = Number(item.confidence);
      if (content.length < 15 || !Number.isFinite(importance) || importance < 2 || importance > 5) continue;
      if (!Number.isFinite(confidence) || confidence < 0.8 || confidence > 1) continue;
      const inserted = await env.DB.prepare(
        "INSERT OR IGNORE INTO memory_candidates(story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status) " +
        "VALUES(?,?,?,?,?,?,?,?,?,'pending')"
      ).bind(
        job.story_id, job.character_id, job.conversation_id, item.layer, content,
        importance, confidence, JSON.stringify([job.character_id]), job.source_message_id
      ).run();
      if (Number(inserted.meta?.changes || 0) > 0) {
        extractedCount++;
        const candidate = await env.DB.prepare(
          "SELECT status FROM memory_candidates WHERE source_message_id=? AND layer=? AND content=? ORDER BY id DESC LIMIT 1"
        ).bind(job.source_message_id, item.layer, content).first();
        if (candidate?.status === "accepted") acceptedCount++;
      }
    }

    const neurons = Number(result?.usage?.neurons || 0);
    if (neurons > 0) {
      const day = new Date().toISOString().slice(0, 10);
      await env.DB.prepare(
        "UPDATE ai_usage_daily SET actual_neurons=actual_neurons+?,updated_at=CURRENT_TIMESTAMP WHERE day=?"
      ).bind(neurons, day).run();
    }
    await env.DB.prepare(
      "UPDATE memory_extraction_jobs SET status='completed',extracted_count=?,accepted_count=?,last_error=NULL,processed_at=CURRENT_TIMESTAMP WHERE id=?"
    ).bind(extractedCount, acceptedCount, job.id).run();
    return { status: "completed", extractedCount, acceptedCount, neurons };
  } catch (error) {
    await env.DB.prepare(
      "UPDATE memory_extraction_jobs SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END,last_error=?,processed_at=CURRENT_TIMESTAMP WHERE id=?"
    ).bind(String(error?.message || error).slice(0, 500), job.id).run();
    return { status: "error", message: String(error?.message || error).slice(0, 180) };
  }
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
  let saved = await env.DB.prepare("SELECT id,session_id,role,content_hash FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
  let duplicate = false;
  if (saved) {
    if (saved.session_id !== sessionId || saved.role !== role || saved.content_hash !== contentHash) fail("Message ID replayed with different content", 409);
    duplicate = true;
  } else {
    try {
      await env.DB.prepare("INSERT INTO messages(conversation_id,session_id,external_message_id,role,content,content_hash) VALUES(?,?,?,?,?,?)")
        .bind(session.conversation_id, sessionId, externalMessageId, role, content, contentHash).run();
    } catch (e) {
      saved = await env.DB.prepare("SELECT id,session_id,role,content_hash FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
      if (!saved || saved.session_id !== sessionId || saved.role !== role || saved.content_hash !== contentHash) throw e;
      duplicate = true;
    }
    if (!saved) saved = await env.DB.prepare("SELECT id,session_id,role,content_hash FROM messages WHERE external_message_id=?").bind(externalMessageId).first();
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
  const extraction = role === "assistant" ? await queueExtraction(env, session, messageId) : null;
  // Never wait for Workers AI during the Chub response lifecycle. Transcript writes
  // complete first; extraction runs in the background and can be retried independently.
  if (role === "assistant" && ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(processNextExtraction(env).catch(error => {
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
    if (path === "/api/chub/turn/context") return response(await retrieveContext(env, x), 200);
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
