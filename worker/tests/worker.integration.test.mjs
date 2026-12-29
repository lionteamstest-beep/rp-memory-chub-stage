import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../index.js";

class D1Statement {
  constructor(db, sql) { this.db=db; this.sql=sql; this.params=[]; }
  bind(...params) { this.params=params; return this; }
  async first() { return this.db.prepare(this.sql).get(...this.params) || null; }
  async all() { return {results:this.db.prepare(this.sql).all(...this.params)}; }
  async run() { const result=this.db.prepare(this.sql).run(...this.params); return {meta:{changes:Number(result.changes),last_row_id:Number(result.lastInsertRowid||0)}}; }
}
class D1Database { constructor(db){this.db=db;} prepare(sql){return new D1Statement(this.db,sql);} }

function embeddingFor(text) {
  const value=String(text).toLocaleLowerCase(), vector=[0,0,0,0];
  if(/compass|instrument|tool|ابزار|قطب/.test(value)) vector[0]=1;
  if(/archive|drowned|آرشیو|بایگانی|غرق/.test(value)) vector[1]=1;
  if(/mira/.test(value)) vector[2]=1;
  if(!vector.some(Boolean)) vector[3]=1;
  return vector;
}

function createDatabase() {
  const db=new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON;");
  const schema = [
    "CREATE TABLE stories(id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',genre TEXT NOT NULL DEFAULT '',setting TEXT NOT NULL DEFAULT '',opening TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE characters(id TEXT PRIMARY KEY,story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE conversations(id TEXT PRIMARY KEY,story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,title TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE chub_sessions(id TEXT PRIMARY KEY,external_session_id TEXT NOT NULL UNIQUE,story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,access_token_hash TEXT,request_window TEXT,request_count INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,session_id TEXT NOT NULL REFERENCES chub_sessions(id) ON DELETE CASCADE,external_message_id TEXT NOT NULL UNIQUE,role TEXT NOT NULL CHECK(role IN ('user','assistant')),content TEXT NOT NULL,content_hash TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE memory_candidates(id INTEGER PRIMARY KEY AUTOINCREMENT,story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,layer TEXT NOT NULL,content TEXT NOT NULL,importance INTEGER NOT NULL DEFAULT 3,confidence REAL NOT NULL DEFAULT 0.6,witness_ids_json TEXT NOT NULL DEFAULT '[]',source_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,status TEXT NOT NULL DEFAULT 'pending',accepted_memory_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)",
    "CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT,story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,layer TEXT NOT NULL,content TEXT NOT NULL,importance INTEGER NOT NULL DEFAULT 3,confidence REAL NOT NULL DEFAULT 1.0,witness_ids_json TEXT NOT NULL DEFAULT '[]',source_candidate_id INTEGER UNIQUE REFERENCES memory_candidates(id) ON DELETE SET NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE UNIQUE INDEX idx_memories_exact_identity ON memories(story_id,character_id,layer,lower(trim(content)))",
    "CREATE INDEX idx_memories_scope ON memories(story_id,character_id,layer,importance,confidence)",
    "CREATE TABLE memory_extraction_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT,story_id TEXT NOT NULL,character_id TEXT NOT NULL,conversation_id TEXT NOT NULL,source_message_id INTEGER NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,extracted_count INTEGER NOT NULL DEFAULT 0,accepted_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,processed_at TEXT)",
    "CREATE INDEX idx_memory_extraction_jobs_pending ON memory_extraction_jobs(status,id)",
    "CREATE TABLE ai_usage_daily(day TEXT PRIMARY KEY,requests INTEGER NOT NULL DEFAULT 0,reserved_neurons REAL NOT NULL DEFAULT 0,actual_neurons REAL NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE chub_bootstrap_limits(ip_hash TEXT PRIMARY KEY,window_start TEXT NOT NULL,request_count INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX idx_messages_conversation ON messages(conversation_id,id)",
    "CREATE INDEX idx_candidates_review ON memory_candidates(status,story_id,created_at)",
    "CREATE INDEX idx_characters_story ON characters(story_id)",
    "CREATE INDEX idx_chub_sessions_story_character ON chub_sessions(story_id,character_id)",
    
  ].join(";\n") + ";";
  db.exec(schema);
  const migration=readFileSync(new URL("../migrations/0003_semantic_graph_memory.sql",import.meta.url),"utf8");
  db.exec(migration);
  const branchMigration=readFileSync(new URL("../migrations/0004_branch_aware_transcript.sql",import.meta.url),"utf8");
  db.exec(branchMigration);
  const evidenceMetricsMigration=readFileSync(new URL("../migrations/0005_evidence_and_extraction_metrics.sql",import.meta.url),"utf8");
  db.exec(evidenceMetricsMigration);
  return db;
}

function makeAI() {
  return { async run(model,input) {
    if(model==="@cf/baai/bge-m3") {
      const texts=Array.isArray(input.text)?input.text:[input.text];
      return {shape:[texts.length,4],data:texts.map(embeddingFor)};
    }
    const transcript=String(input.messages?.[1]?.content||"");
    if(model==="@cf/mistralai/mistral-small-3.1-24b-instruct") {
      const marker="CLAIMS TO CHECK:\\n";
      const raw=transcript.includes(marker)?transcript.split(marker)[1]:"[]";
      const claims=JSON.parse(raw);
      return {response:JSON.stringify({verdicts:claims.map(item=>({index:item.index,ok:true,reason:"evidence supports claim"}))}),usage:{neurons:2}};
    }
    const replacement=transcript.includes("SECOND_FACT");
    const memory=replacement ? {
      layer:"relationship",content:"Mira replaced the obsidian compass with the silver compass in Year 2.",
      importance:5,confidence:0.99,
      evidenceQuote:"SECOND_FACT: In Year 2, Mira replaces the obsidian compass with a silver compass.",evidenceMessageId:3,
      entities:[{name:"Mira",type:"character",role:"subject"},{name:"silver compass",type:"object"}],
      concepts:["replacement of a navigation artifact"],
      relations:[{subject:"Mira",predicate:"owns",object:"silver compass",valid_from:"Year 2",supersedes_previous:true,confidence:0.99}]
    } : {
      layer:"story",content:"Mira's obsidian compass points toward the drowned archive.",
      importance:5,confidence:0.99,
      evidenceQuote:"Remember FIRST_FACT: Mira's obsidian compass points toward the drowned archive.",evidenceMessageId:1,
      entities:[{name:"Mira",type:"character",role:"subject",aliases:["M. Vale"]},{name:"obsidian compass",type:"object"},{name:"drowned archive",type:"location"}],
      concepts:["navigation artifact","hidden archive"],
      relations:[
        {subject:"Mira",predicate:"owns",object:"obsidian compass",valid_from:"Year 1",supersedes_previous:false,confidence:0.99},
        {subject:"obsidian compass",predicate:"points toward",object:"drowned archive",valid_from:"Year 1",supersedes_previous:false,confidence:0.99}
      ]
    };
    return {response:JSON.stringify({memories:[memory]}),usage:{neurons:5}};
  }};
}

async function call(env,path,payload,token="",ctx=null) {
  const request=new Request("https://rp-memory.test"+path,{method:"POST",headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(payload)});
  const response=await worker.fetch(request,env,ctx||{});
  return {status:response.status,body:await response.json()};
}

test("Worker E2E: semantic recall, negative recall, isolation and temporal supersession",async()=>{
  const sqlite=createDatabase(), env={DB:new D1Database(sqlite),AI:makeAI()};
  const tokenA="a".repeat(64),tokenB="b".repeat(64);
  const openedA=await call(env,"/api/chub/session/open",{externalSessionId:"test-chat-A",clientToken:tokenA,storyId:"story-A",characterId:"character-A",title:"Test story",story:{title:"Test story"},character:{name:"Mira",description:"Test character"}});
  assert.equal(openedA.status,201);
  const sessionA=openedA.body.id;
  const commit=async(role,id,content)=>{
    const pending=[],ctx={waitUntil(promise){pending.push(promise);}};
    const result=await call(env,"/api/chub/turn/commit",{sessionId:sessionA,externalMessageId:"test-chat-A:"+role+":"+id,role,content},tokenA,ctx);
    assert.equal(result.status,200);
    await Promise.all(pending);
    return result.body;
  };
  await commit("user","1","Remember FIRST_FACT: Mira's obsidian compass points toward the drowned archive.");
  await commit("assistant","1","The compass is now part of the established story.");

  assert.ok(sqlite.prepare("SELECT COUNT(*) AS n FROM memory_candidate_evidence").get().n >= 1,"candidate keeps exact source evidence; jobs="+JSON.stringify(sqlite.prepare("SELECT status,last_error FROM memory_extraction_jobs").all())+" metrics="+JSON.stringify(sqlite.prepare("SELECT outcome,error FROM memory_extraction_metrics").all()));
  assert.ok(sqlite.prepare("SELECT COUNT(*) AS n FROM memory_evidence").get().n >= 1,"accepted memory keeps exact source evidence");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memory_entity_aliases WHERE canonical_alias='m vale'").get().n,1,"explicit aliases are stored against their canonical entity");
  const aliasRecall=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"M. Vale",limit:12},tokenA);
  assert.ok(aliasRecall.body.relations.some(relation=>relation.subject==="Mira"),"an explicit alias resolves to the same graph entity");
  assert.ok(aliasRecall.body.memories.some(memory=>memory.content.includes("obsidian compass")),"an explicit alias retrieves memories linked to the canonical entity");
  const firstMetric=sqlite.prepare("SELECT outcome,extractor_calls,total_ms,transcript_messages FROM memory_extraction_metrics ORDER BY job_id LIMIT 1").get();
  assert.equal(firstMetric.outcome,"completed");
  assert.ok(firstMetric.extractor_calls>=1);
  assert.ok(firstMetric.total_ms>=0);
  assert.ok(firstMetric.transcript_messages>=1);

  const multilingual=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"کدام ابزار مسیر آرشیو غرق‌شده را نشان می‌دهد؟",limit:12},tokenA);
  assert.equal(multilingual.status,200);
  assert.equal(multilingual.body.retrievalMode,"hybrid-vector+lexical+graph");
  assert.ok(multilingual.body.memories.some(memory=>memory.content.includes("obsidian compass")));
  assert.equal(multilingual.body.activeSummary.includes("obsidian compass"),false,"episodic story facts stay in archival memory, not the active profile");
  assert.ok(multilingual.body.entities.some(entity=>entity.name==="obsidian compass"));
  assert.ok(multilingual.body.concepts.some(concept=>concept.name==="navigation artifact"));
  const graphExpanded=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"What instrument guides Mira toward that place?",limit:12},tokenA);
  assert.ok(graphExpanded.body.relations.some(relation=>relation.object_value==="drowned archive"),"graph relations attached to semantically retrieved memories expand one hop");

  // A legacy test fixture accidentally landed in this exact production scope.
  // Keep it stored for audit, but it must never be visible as story canon.
  sqlite.prepare("INSERT INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json,embedding_json) VALUES(?,?,?,?,?,?,?,?)")
    .run("story-A","character-A","semantic","TEST-ONLY MEMORY: Mira has a silver compass sewn into her sleeve.",5,0.99,JSON.stringify(["character-A"]),JSON.stringify(embeddingFor("Mira compass sleeve")));
  const quarantined=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"What compass is sewn into Mira's sleeve?",limit:12},tokenA);
  assert.equal(quarantined.body.memories.some(memory=>memory.content.startsWith("TEST-ONLY MEMORY:")),false);
  assert.equal(quarantined.body.relations.some(relation=>/sleeve/i.test(String(relation.subject)+" "+String(relation.predicate)+" "+String(relation.object_value))),false);
  assert.equal(quarantined.body.memoryCount,1,"test-only records remain stored but are excluded from the production memory count");
  assert.equal(quarantined.body.activeSummary.includes("TEST-ONLY MEMORY:"),false,"cached profile summaries must not re-inject quarantined fixtures");

  const unrelated=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"What color is the dragon's cloak?",limit:12},tokenA);
  assert.equal(unrelated.status,200);
  assert.equal(unrelated.body.memories.length,0,"unrelated queries must not retrieve an unsupported fact");

  const openedB=await call(env,"/api/chub/session/open",{externalSessionId:"test-chat-B",clientToken:tokenB,storyId:"story-B",characterId:"character-B",title:"Separate story",story:{title:"Separate story"},character:{name:"Mira",description:"Different scope"}});
  assert.equal(openedB.status,201);
  const isolated=await call(env,"/api/chub/turn/context",{sessionId:openedB.body.id,query:"کدام ابزار مسیر آرشیو غرق‌شده را نشان می‌دهد؟",limit:12},tokenB);
  assert.equal(isolated.status,200);
  assert.equal(isolated.body.memories.length,0,"another character/story must not receive this scope's memories");

  await commit("user","2","SECOND_FACT: In Year 2, Mira replaces the obsidian compass with a silver compass.");
  await commit("assistant","2","Mira now carries the silver compass.");
  const relationRows=sqlite.prepare("SELECT r.id,r.supersedes_relation_id,r.status,r.valid_to,e.display_name AS subject,r.predicate,r.object_value FROM memory_relations r JOIN memory_entities e ON e.id=r.subject_entity_id WHERE r.story_id='story-A' AND r.character_id='character-A' ORDER BY r.id").all();
  assert.equal(relationRows.length,3);
  // Old relation rows remain immutable so a sibling swipe can still see its canon.
  // The newer relation points to the superseded row; effective status is branch-derived.
  assert.equal(relationRows[0].status,"active");
  assert.equal(Number(relationRows[2].supersedes_relation_id),Number(relationRows[0].id));
  assert.equal(relationRows[2].status,"active");
  assert.equal(relationRows[2].object_value,"silver compass");
  const graphRecall=await call(env,"/api/chub/turn/context",{sessionId:sessionA,query:"Which compass does Mira own?",limit:12},tokenA);
  assert.ok(graphRecall.body.relations.some(relation=>relation.object_value==="silver compass"&&relation.status==="active"));
  assert.ok(graphRecall.body.relations.some(relation=>relation.object_value==="obsidian compass"&&relation.status==="superseded"));
  assert.ok(graphRecall.body.activeSummary.includes("silver compass"));
  sqlite.close();
});

test("branch lineage isolates swipe memories and recovers the last head after reload",async()=>{
  const sqlite=createDatabase(),env={DB:new D1Database(sqlite),AI:makeAI()};
  const token="7".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{
    externalSessionId:"branch-chat",clientToken:token,storyId:"branch-story",characterId:"branch-character",
    title:"Branch test",story:{title:"Branch test"},character:{name:"Mira"}
  });
  assert.equal(opened.status,201);
  const sessionId=opened.body.id;
  const commit=async(role,id,content,parent="@latest",speakerId="")=>{
    const result=await call(env,"/api/chub/turn/commit",{
      sessionId,externalMessageId:"branch-chat:"+role+":"+id,role,content,
      parentExternalMessageId:parent,speakerId
    },token);
    assert.equal(result.status,200);
    return result.body;
  };
  const rootUser=await commit("user","root-u","Mira enters the observatory.");
  const rootAssistant=await commit("assistant","root-a","Mira stands beside the observatory window.","branch-chat:user:root-u","bot-root");
  const aUser=await commit("user","a-u","Mira considers the silver key.","branch-chat:assistant:root-a");
  const aAssistant=await commit("assistant","a-a","Mira hides the silver key beneath the west stair.","branch-chat:user:a-u","bot-same-name-A");
  const bUser=await commit("user","b-u","Mira considers the silver key.","branch-chat:assistant:root-a");
  const bAssistant=await commit("assistant","b-a","Mira throws the silver key into the river.","branch-chat:user:b-u","bot-same-name-B");

  const conversationId=sqlite.prepare("SELECT conversation_id FROM chub_sessions WHERE id=?").get(sessionId).conversation_id;
  const sourceA=sqlite.prepare("SELECT id FROM messages WHERE external_message_id=?").get("branch-chat:assistant:a-a").id;
  const sourceB=sqlite.prepare("SELECT id FROM messages WHERE external_message_id=?").get("branch-chat:assistant:b-a").id;
  for(const [content,source] of [
    ["Mira hides the silver key beneath the west stair.",sourceA],
    ["Mira throws the silver key into the river.",sourceB]
  ]){
    const candidate=sqlite.prepare("INSERT INTO memory_candidates(story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status) VALUES(?,?,?,?,?,?,?,?,?,'accepted')").run(
      "branch-story","branch-character",conversationId,"episodic",content,5,0.99,JSON.stringify(["branch-character"]),source
    );
    sqlite.prepare("INSERT INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json,source_candidate_id) VALUES(?,?,?,?,?,?,?,?)").run(
      "branch-story","branch-character","episodic",content,5,0.99,JSON.stringify(["branch-character"]),Number(candidate.lastInsertRowid)
    );
  }
  const branchA=await call(env,"/api/chub/turn/context",{
    sessionId,query:"Where is the silver key?",limit:12,branchHeadExternalMessageId:"branch-chat:assistant:a-a"
  },token);
  const branchB=await call(env,"/api/chub/turn/context",{
    sessionId,query:"Where is the silver key?",limit:12,branchHeadExternalMessageId:"branch-chat:assistant:b-a"
  },token);
  assert.ok(branchA.body.memories.some(memory=>memory.content.includes("west stair")));
  assert.equal(branchA.body.memories.some(memory=>memory.content.includes("river")),false);
  assert.ok(branchB.body.memories.some(memory=>memory.content.includes("river")));
  assert.equal(branchB.body.memories.some(memory=>memory.content.includes("west stair")),false);

  // Replaying an already committed @latest message is idempotent and must not
  // rewind the durable session head to that older message.
  const replay=await call(env,"/api/chub/turn/commit",{
    sessionId,externalMessageId:"branch-chat:user:root-u",role:"user",
    content:"Mira enters the observatory.",parentExternalMessageId:"@latest"
  },token);
  assert.equal(replay.status,200);
  assert.equal(replay.body.duplicate,true);

  // A fresh Stage with no local message-state head asks for @latest; the durable
  // session pointer restores the most recently committed branch, not an empty chat.
  const recovered=await call(env,"/api/chub/turn/context",{sessionId,query:"silver key",limit:12},token);
  assert.equal(recovered.body.branchHeadExternalMessageId,"branch-chat:assistant:b-a");
  assert.ok(recovered.body.memories.some(memory=>memory.content.includes("river")));
  assert.equal(rootUser.duplicate,false);
  assert.equal(rootAssistant.duplicate,false);
  assert.equal(aAssistant.duplicate,false);
  assert.equal(bAssistant.duplicate,false);
  // Same display name is irrelevant: unique speaker IDs are archived independently.
  const speakers=sqlite.prepare("SELECT DISTINCT speaker_id FROM messages WHERE role='assistant' AND speaker_id LIKE 'bot-same-name-%' ORDER BY speaker_id").all();
  assert.deepEqual(speakers.map(row=>row.speaker_id),["bot-same-name-A","bot-same-name-B"]);
  sqlite.close();
});

test("independent fact checker rejects unsupported claims without losing transcript",async()=>{
  const sqlite=createDatabase();
  const env={DB:new D1Database(sqlite),AI:{async run(model,input){
    if(model==="@cf/baai/bge-m3"){
      const texts=Array.isArray(input.text)?input.text:[input.text];
      return {shape:[texts.length,4],data:texts.map(embeddingFor)};
    }
    if(model==="@cf/mistralai/mistral-small-3.1-24b-instruct"){
      const user=String(input.messages?.[1]?.content||"");
      const raw=user.split("CLAIMS TO CHECK:\\n")[1]||"[]";
      const claims=JSON.parse(raw);
      return {response:JSON.stringify({verdicts:claims.map(item=>({index:item.index,ok:false,reason:"quote does not prove ownership"}))}),usage:{neurons:1}};
    }
    return {response:JSON.stringify({memories:[{
      layer:"character",content:"Mira owns a red compass.",importance:4,confidence:0.99,
      evidenceQuote:"Mira carries a red compass.",evidenceMessageId:1
    }]}),usage:{neurons:2}};
  }}};
  const token="8".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{
    externalSessionId:"checker-chat",clientToken:token,storyId:"checker-story",characterId:"checker-character",
    title:"Checker test",story:{title:"Checker test"},character:{name:"Mira"}
  });
  const sessionId=opened.body.id,background=[];
  await call(env,"/api/chub/turn/commit",{
    sessionId,externalMessageId:"checker-chat:user:1",role:"user",content:"Mira carries a red compass."
  },token);
  const committed=await call(env,"/api/chub/turn/commit",{
    sessionId,externalMessageId:"checker-chat:assistant:1",role:"assistant",content:"Mira shows the compass."
  },token,{waitUntil(promise){background.push(promise);}});
  assert.equal(committed.status,200);
  await Promise.all(background);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id=?").get(sessionId).n,2);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memory_candidates WHERE story_id='checker-story'").get().n,0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE story_id='checker-story'").get().n,0);
  const job=sqlite.prepare("SELECT status FROM memory_extraction_jobs WHERE conversation_id=(SELECT conversation_id FROM chub_sessions WHERE id=?)").get(sessionId);
  assert.equal(job.status,"completed","a rejected claim is a successful verification outcome, not a failed extraction; job="+JSON.stringify(job)+" metrics="+JSON.stringify(sqlite.prepare("SELECT outcome,error FROM memory_extraction_metrics").all()));
  sqlite.close();
});

test("legacy parentless sessions retain prior memory recall after branch-aware migration",async()=>{
  const sqlite=createDatabase(),env={DB:new D1Database(sqlite),AI:makeAI()};
  const token="9".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{
    externalSessionId:"legacy-chat",clientToken:token,storyId:"legacy-story",characterId:"legacy-character",
    title:"Legacy transcript",story:{title:"Legacy transcript"},character:{name:"Mira"}
  });
  assert.equal(opened.status,201);
  const sessionId=opened.body.id;
  const first=await call(env,"/api/chub/turn/commit",{
    sessionId,externalMessageId:"legacy-chat:user:old-1",role:"user",content:"The ancient map is kept in the north tower."
  },token);
  const second=await call(env,"/api/chub/turn/commit",{
    sessionId,externalMessageId:"legacy-chat:assistant:old-2",role:"assistant",content:"Mira confirms the map's location."
  },token);
  assert.equal(first.status,200);
  assert.equal(second.status,200);
  const conversationId=sqlite.prepare("SELECT conversation_id FROM chub_sessions WHERE id=?").get(sessionId).conversation_id;
  const source=sqlite.prepare("SELECT id FROM messages WHERE external_message_id=?").get("legacy-chat:user:old-1").id;
  // Simulate pre-0004 rows: no parent links or stable speaker IDs.
  sqlite.prepare("UPDATE messages SET parent_message_id=NULL,speaker_id=NULL WHERE session_id=?").run(sessionId);
  const candidate=sqlite.prepare("INSERT INTO memory_candidates(story_id,character_id,conversation_id,layer,content,importance,confidence,witness_ids_json,source_message_id,status) VALUES(?,?,?,?,?,?,?,?,?,'accepted')").run(
    "legacy-story","legacy-character",conversationId,"story","The ancient map is kept in the north tower.",5,0.99,JSON.stringify(["legacy-character"]),source
  );
  sqlite.prepare("INSERT INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json,source_candidate_id) VALUES(?,?,?,?,?,?,?,?)").run(
    "legacy-story","legacy-character","story","The ancient map is kept in the north tower.",5,0.99,JSON.stringify(["legacy-character"]),Number(candidate.lastInsertRowid)
  );
  const context=await call(env,"/api/chub/turn/context",{
    sessionId,query:"Where is the ancient map?",limit:12,branchHeadExternalMessageId:"legacy-chat:assistant:old-2"
  },token);
  assert.equal(context.status,200);
  assert.ok(context.body.memories.some(memory=>memory.content.includes("north tower")));
  sqlite.close();
});

test("context retrieval never waits for a slow background extraction",async()=>{
  const sqlite=createDatabase();
  let finishExtractor;
  const background=[];
  const env={DB:new D1Database(sqlite),AI:{async run(model,input){
    if(model==="@cf/baai/bge-m3"){
      const texts=Array.isArray(input.text)?input.text:[input.text];
      return {shape:[texts.length,4],data:texts.map(embeddingFor)};
    }
    return new Promise(resolve=>{finishExtractor=()=>resolve({response:JSON.stringify({memories:[]}),usage:{neurons:1}});});
  }}};
  const token="c".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{externalSessionId:"slow-extractor-chat",clientToken:token,storyId:"slow-story",characterId:"slow-character",title:"Slow extraction",story:{title:"Slow extraction"},character:{name:"Mika"}});
  assert.equal(opened.status,201);
  const sessionId=opened.body.id;
  await call(env,"/api/chub/turn/commit",{sessionId,externalMessageId:"slow-extractor-chat:user:1",role:"user",content:"Mika keeps a green notebook labelled ORBIT-73."},token);
  const committed=await call(env,"/api/chub/turn/commit",{sessionId,externalMessageId:"slow-extractor-chat:assistant:1",role:"assistant",content:"Mika confirms the notebook is important."},token,{waitUntil(promise){background.push(promise);}});
  assert.equal(committed.status,200);
  for(let i=0;i<20&&!finishExtractor;i++) await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(typeof finishExtractor,"function","background extractor should have started");
  const started=Date.now();
  const contextBackground=[];
  const context=await call(env,"/api/chub/turn/context",{sessionId,query:"Where is the ORBIT-73 notebook?",limit:12},token,{waitUntil(promise){contextBackground.push(promise);}});
  const elapsed=Date.now()-started;
  assert.equal(context.status,200);
  assert.ok(elapsed<1000,"context retrieval must not wait for the unresolved extraction model call");
  assert.equal(context.body.memoryFreshness.ready,false,"unprocessed facts must not be presented as fresh");
  assert.ok(context.body.memoryFreshness.pending+context.body.memoryFreshness.processing>0);
  finishExtractor();
  await Promise.all(background);
  await Promise.all(contextBackground);
  sqlite.close();
});

test("session resume preserves transcript and long-term recall after refresh",async()=>{
  const sqlite=createDatabase(),env={DB:new D1Database(sqlite),AI:makeAI()};
  const token="d".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{externalSessionId:"resume-chat",clientToken:token,storyId:"resume-story",characterId:"resume-character",title:"Resume test",story:{title:"Resume test"},character:{name:"Mira"}});
  assert.equal(opened.status,201);
  const sessionId=opened.body.id;
  for(const [role,id,content] of [
    ["user","1","Remember FIRST_FACT: Mira's obsidian compass points toward the drowned archive."],
    ["assistant","1","The compass is now part of the established story."]
  ]){
    const jobs=[],ctx={waitUntil(promise){jobs.push(promise);}};
    const result=await call(env,"/api/chub/turn/commit",{sessionId,externalMessageId:"resume-chat:"+role+":"+id,role,content},token,ctx);
    assert.equal(result.status,200);
    await Promise.all(jobs);
  }
  const resumed=await call(env,"/api/chub/session/open",{externalSessionId:"resume-chat",clientToken:token,storyId:"resume-story",characterId:"resume-character",title:"Resume test",story:{title:"Resume test"},character:{name:"Mira"}});
  assert.equal(resumed.status,201);
  assert.equal(resumed.body.resumed,true);
  assert.equal(resumed.body.id,sessionId);
  const rows=await sqlite.prepare("SELECT role,content FROM messages WHERE session_id=? ORDER BY id").all(sessionId);
  assert.equal(rows.length,2,"refresh must not duplicate or lose transcript messages");
  const context=await call(env,"/api/chub/turn/context",{sessionId,query:"Where does Mira's obsidian compass point?",limit:12},token);
  assert.ok(context.body.memories.some(memory=>memory.content.includes("drowned archive")));
  sqlite.close();
});

test("daily extraction quota defers work without losing jobs or blocking retrieval",async()=>{
  const sqlite=createDatabase(),env={DB:new D1Database(sqlite),AI:makeAI()};
  const token="e".repeat(64),day=new Date().toISOString().slice(0,10);
  sqlite.prepare("INSERT INTO ai_usage_daily(day,requests,reserved_neurons,actual_neurons) VALUES(?,?,?,?)").run(day,25,7500,0);
  const opened=await call(env,"/api/chub/session/open",{externalSessionId:"quota-chat",clientToken:token,storyId:"quota-story",characterId:"quota-character",title:"Quota test",story:{title:"Quota test"},character:{name:"Mira"}});
  const sessionId=opened.body.id;
  await call(env,"/api/chub/turn/commit",{sessionId,externalMessageId:"quota-chat:user:1",role:"user",content:"Mira permanently owns a silver compass."},token);
  const background=[],committed=await call(env,"/api/chub/turn/commit",{sessionId,externalMessageId:"quota-chat:assistant:1",role:"assistant",content:"Mira confirms the silver compass is hers."},token,{waitUntil(promise){background.push(promise);}});
  assert.equal(committed.status,200);
  await Promise.all(background);
  const job=sqlite.prepare("SELECT status,attempts FROM memory_extraction_jobs WHERE conversation_id=(SELECT conversation_id FROM chub_sessions WHERE id=?)").get(sessionId);
  assert.equal(job.status,"pending");
  assert.equal(job.attempts,0,"quota wait must release the lease without burning retries");
  const context=await call(env,"/api/chub/turn/context",{sessionId,query:"What compass does Mira own?",limit:12},token);
  assert.equal(context.status,200);
  assert.equal(context.body.memoryFreshness.ready,false);
  sqlite.close();
});

test("context reads globally backfill embeddings for existing memories across characters",async()=>{
  const sqlite=createDatabase(),env={DB:new D1Database(sqlite),AI:makeAI()};
  const token="f".repeat(64);
  const opened=await call(env,"/api/chub/session/open",{externalSessionId:"embedding-backfill-chat",clientToken:token,storyId:"active-story",characterId:"active-character",title:"Backfill test",story:{title:"Backfill test"},character:{name:"Mika"}});
  assert.equal(opened.status,201);
  for(const [story,character,content] of [
    ["old-story-A","old-character-A","Mira owns a brass compass."],
    ["old-story-B","old-character-B","Ren keeps a blue map."],
    ["old-story-C","old-character-C","Kaito guards the northern gate."]
  ]){
    sqlite.prepare("INSERT INTO stories(id,title) VALUES(?,?)").run(story,story);
    sqlite.prepare("INSERT INTO characters(id,story_id,name) VALUES(?,?,?)").run(character,story,character);
    sqlite.prepare("INSERT INTO memories(story_id,character_id,layer,content,importance,confidence,witness_ids_json) VALUES(?,?,?,?,?,?,?)").run(story,character,"character",content,4,0.95,JSON.stringify([character]));
  }
  const background=[];
  const context=await call(env,"/api/chub/turn/context",{sessionId:opened.body.id,query:"What is known about Mika?",limit:8},token,{waitUntil(promise){background.push(promise);}});
  assert.equal(context.status,200);
  await Promise.all(background);
  const count=sqlite.prepare("SELECT COUNT(*) AS n FROM memories WHERE embedding_json IS NOT NULL").get().n;
  assert.equal(count,3,"background backfill should embed existing records across unrelated character scopes");
  sqlite.close();
});
