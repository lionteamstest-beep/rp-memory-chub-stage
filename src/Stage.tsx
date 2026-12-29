import { ReactElement } from "react";
import { StageBase, InitialData, Message, StageResponse } from "@chub-ai/stages-ts";
import { LoadResponse } from "@chub-ai/stages-ts/dist/types/load";

type Layer = "core" | "character" | "relationship" | "story" | "semantic" | "episodic" | "world_lore";
type Effect = { path: string; op: "set" | "increment" | "decrement" | "add" | "remove"; value?: any; reason?: string };
type Condition = { path?: string; op?: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "exists"; value?: any; all?: Condition[]; any?: Condition[]; not?: Condition };
type Rule = { id: string; name: string; description?: string; enabled: boolean; priority: number; condition: Condition; effects: Effect[] };
type Memory = { id: string; layer: Layer; content: string; importance: number; confidence: number; createdAt: string };
type CharacterState = { level: number; powers: string[]; stats: Record<string, number>; status: string[]; [key: string]: any };
type RPState = {
  schemaVersion: 1;
  world: { name: string; year: number; month: number; day: number; hour: number; minute: number; sunriseHour: number; sunsetHour: number; timeOfDay: string; [key: string]: any };
  characters: Record<string, CharacterState>;
  memories: Memory[];
  rules: Rule[];
  pendingRules: Rule[];
  ruleMatches: Record<string, boolean>;
  events: Array<{ id: string; description: string; createdAt: string }>;
  bridgeSessionId?: string;
  remoteAccessToken?: string;
  remoteMigrationNotice?: string;
  remoteStoryId?: string;
  remoteCharacterId?: string;
  remoteStatus?: string;
  queuedRemoteObservations?: Array<{layer: Layer; content: string; importance: number; confidence: number}>;
  archiveQueue?: Array<{ externalMessageId: string; role: "user" | "assistant"; content: string; parentExternalMessageId?: string; speakerId?: string; observations?: Array<{layer: Layer; content: string; importance: number; confidence: number}> }>;
  remoteArchivedMessages?: number;
  remoteMemoryCount?: number;
  remoteExtractionStatus?: string;
  remoteExtractionMetrics?: { sampleCount: number; avgQueueWaitMs: number; avgTotalMs: number; avgExtractorMs: number; avgCheckerMs: number; avgEmbeddingMs: number; avgPersistenceMs: number; completed: number; errors: number };
  remoteWorkerVersion?: string;
  // Message State is branch-specific in Chub; this head is restored on swipe/jump.
  branchHeadExternalMessageId?: string;
};

type Config = { memoryLimit?: number; contextLimit?: number; showStatus?: boolean; remoteMemoryUrl?: string; remoteMemoryToken?: string };
type InitState = { initializedAt: string; worldName: string; bridgeSessionId?: string; remoteAccessToken?: string; remoteStoryId?: string; remoteCharacterId?: string };
type ChatState = {
  note?: string;
  // Chat State is shared across swipes and is a second durable copy of the
  // remote identity; Message State remains branch-specific.
  identity?: { bridgeSessionId?: string; remoteAccessToken?: string; remoteStoryId?: string; remoteCharacterId?: string };
};
type MessageState = RPState;

const LAYERS: Layer[] = ["core", "character", "relationship", "story", "semantic", "episodic", "world_lore"];
const STAGE_VERSION = "0.1.0-exp.20261229.13";
const MAX_MEMORIES = 300;
const MAX_EVENTS = 100;
const UPDATE_TAG = /<rp_memory_update>([\s\S]*?)<\/rp_memory_update>/i;

function initialState(worldName = "Untitled World"): RPState {
  return {
    schemaVersion: 1,
    world: { name: worldName, year: 1, month: 1, day: 1, hour: 8, minute: 0, sunriseHour: 6, sunsetHour: 18, timeOfDay: "day" },
    characters: {},
    memories: [],
    rules: [],
    pendingRules: [],
    ruleMatches: {},
    events: [],
    bridgeSessionId: "",
    archiveQueue: [],
    remoteArchivedMessages: 0,
    remoteMemoryCount: 0,
    remoteExtractionStatus: "Waiting for the first archived assistant turn",
  };
}
function normalizeState(value: any, worldName = "Untitled World"): RPState {
  const base = initialState(worldName);
  const source = value && typeof value === "object" ? value : {};
  const world = source.world && typeof source.world === "object" ? source.world : {};
  const metrics = source.remoteExtractionMetrics && typeof source.remoteExtractionMetrics === "object"
    ? source.remoteExtractionMetrics : undefined;
  return {
    ...base,
    ...source,
    schemaVersion: 1,
    world: { ...base.world, ...world },
    characters: source.characters && typeof source.characters === "object" && !Array.isArray(source.characters) ? source.characters : {},
    memories: Array.isArray(source.memories) ? source.memories : [],
    rules: Array.isArray(source.rules) ? source.rules : [],
    pendingRules: Array.isArray(source.pendingRules) ? source.pendingRules : [],
    ruleMatches: source.ruleMatches && typeof source.ruleMatches === "object" && !Array.isArray(source.ruleMatches) ? source.ruleMatches : {},
    events: Array.isArray(source.events) ? source.events : [],
    archiveQueue: Array.isArray(source.archiveQueue) ? source.archiveQueue : [],
    remoteExtractionMetrics: metrics
  };
}
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }
function safePath(path: string): boolean {
  const parts = String(path || "").split(".");
  return parts.length >= 2 && parts.length <= 6 && parts.every(p => /^[a-zA-Z0-9_-]+$/.test(p) && !["__proto__", "prototype", "constructor"].includes(p));
}
function getPath(object: any, path: string): any {
  return path.split(".").reduce((v, key) => v == null ? undefined : v[key], object);
}
function setPath(object: any, path: string, value: any): void {
  if (!safePath(path)) throw new Error("Unsafe state path");
  const parts = path.split(".");
  let target = object;
  for (const key of parts.slice(0, -1)) {
    if (!target[key] || typeof target[key] !== "object" || Array.isArray(target[key])) target[key] = {};
    target = target[key];
  }
  target[parts[parts.length - 1]] = value;
}
function matches(condition: Condition, context: any): boolean {
  if (condition.all) return condition.all.every(item => matches(item, context));
  if (condition.any) return condition.any.some(item => matches(item, context));
  if (condition.not) return !matches(condition.not, context);
  if (!condition.path || !condition.op || !safePath(condition.path)) return false;
  const actual = getPath(context, condition.path);
  switch (condition.op) {
    case "eq": return actual === condition.value;
    case "neq": return actual !== condition.value;
    case "gt": return Number(actual) > Number(condition.value);
    case "gte": return Number(actual) >= Number(condition.value);
    case "lt": return Number(actual) < Number(condition.value);
    case "lte": return Number(actual) <= Number(condition.value);
    case "in": return Array.isArray(condition.value) && condition.value.includes(actual);
    case "contains": return Array.isArray(actual) ? actual.includes(condition.value) : String(actual ?? "").includes(String(condition.value));
    case "exists": return condition.value === false ? actual === undefined : actual !== undefined;
    default: return false;
  }
}
function applyEffects(context: any, effects: Effect[]): any {
  const next = clone(context);
  for (const effect of effects) {
    if (!safePath(effect.path) || !["set", "increment", "decrement", "add", "remove"].includes(effect.op)) continue;
    const before = getPath(next, effect.path);
    let after: any;
    if (effect.op === "set") after = effect.value;
    else if (effect.op === "increment") after = Number(before || 0) + Number(effect.value ?? 1);
    else if (effect.op === "decrement") after = Number(before || 0) - Number(effect.value ?? 1);
    else if (effect.op === "add") { const list = Array.isArray(before) ? [...before] : []; if (!list.includes(effect.value)) list.push(effect.value); after = list; }
    else after = (Array.isArray(before) ? before : []).filter(item => item !== effect.value);
    setPath(next, effect.path, after);
  }
  return next;
}
function advanceWorldClock(world: RPState["world"], minutes: number): void {
  const amount = Math.trunc(Number(minutes));
  if (!Number.isFinite(amount) || amount < 0 || amount > 525600) return;
  const date = new Date(0);
  date.setUTCFullYear(world.year, world.month - 1, world.day);
  date.setUTCHours(world.hour, world.minute, 0, 0);
  date.setTime(date.getTime() + amount * 60000);
  world.year = date.getUTCFullYear();
  world.month = date.getUTCMonth() + 1;
  world.day = date.getUTCDate();
  world.hour = date.getUTCHours();
  world.minute = date.getUTCMinutes();
}
function deriveTimeOfDay(world: RPState["world"]): string {
  return world.hour >= world.sunriseHour && world.hour < world.sunsetHour ? "day" : "night";
}
function ensureCharacter(state: RPState, id: string): CharacterState {
  if (!state.characters[id]) state.characters[id] = { level: 1, powers: [], stats: {}, status: [] };
  return state.characters[id];
}
function evaluateRules(state: RPState, characterId: string): RPState {
  const next = clone(state);
  next.world.timeOfDay = deriveTimeOfDay(next.world);
  const context = { world: next.world, character: ensureCharacter(next, characterId) };
  const ordered = [...next.rules].filter(r => r.enabled).sort((a,b) => a.priority - b.priority);
  next.ruleMatches = next.ruleMatches || {};
  for (const rule of ordered) {
    const matched = matches(rule.condition, context);
    const activated = matched && next.ruleMatches[rule.id] !== true;
    next.ruleMatches[rule.id] = matched;
    if (activated) {
      const updated = applyEffects(context, rule.effects);
      context.character = updated.character;
      context.world = updated.world;
    }
  }
  next.characters[characterId] = context.character;
  next.world = context.world;
  return next;
}
function parseUpdate(content: string): { clean: string; update: any | null } {
  const match = content.match(UPDATE_TAG);
  if (!match) return { clean: content, update: null };
  try { return { clean: content.replace(match[0], "").trimEnd(), update: JSON.parse(match[1].trim()) }; }
  catch { return { clean: content, update: null }; }
}
function validRule(rule: any): rule is Rule {
  return !!rule && typeof rule.name === "string" && !!rule.condition && Array.isArray(rule.effects)
    && rule.effects.every((e: any) => safePath(e.path) && ["set","increment","decrement","add","remove"].includes(e.op));
}
function applyModelUpdate(state: RPState, update: any, characterId: string): RPState {
  const next = clone(state);
  if (typeof update.event === "string" && update.event.trim()) {
    next.events.push({ id: cryptoId(), description: update.event.slice(0,1000), createdAt: new Date().toISOString() });
    next.events = next.events.slice(-MAX_EVENTS);
  }
  if (Array.isArray(update.memories)) addModelMemories(next, update.memories);
  const char = ensureCharacter(next, characterId);
  if (Number.isFinite(Number(update.timeAdvanceMinutes)) && Number(update.timeAdvanceMinutes) > 0) {
    advanceWorldClock(next.world, Number(update.timeAdvanceMinutes));
  }
  if (Array.isArray(update.statePatch)) {
    for (const patch of update.statePatch.slice(0,20)) {
      const path = String(patch.path || "");
      if (!safePath(path) || !(path.startsWith("character.") || path.startsWith("world."))) continue;
      const root = { character: char, world: next.world };
      const changed = applyEffects(root, [{ path, op: patch.op, value: patch.value, reason: patch.reason }]);
      Object.assign(char, changed.character || {});
      Object.assign(next.world, changed.world || {});
    }
  }
  if (Array.isArray(update.proposedRules)) {
    for (const proposal of update.proposedRules.slice(0,5)) {
      const rule = { ...proposal, id: cryptoId(), enabled: false, priority: Number(proposal.priority || 100) };
      if (validRule(rule)) next.pendingRules.push(rule);
    }
    next.pendingRules = next.pendingRules.slice(-20);
  }
  next.world.timeOfDay = deriveTimeOfDay(next.world);
  next.characters[characterId] = char;
  return next;
}
function normalizeMemoryContent(content: string): string {
  return content.toLocaleLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function validMemoryObservation(item: any): item is {layer: Layer; content: string; importance: number; confidence: number} {
  if (!item || !LAYERS.includes(item.layer) || typeof item.content !== "string") return false;
  const content = item.content.replace(/\s+/g, " ").trim();
  if (content.length < 40 || content.length > 1200) return false;
  if (/^(hi|hello|hey|ok|okay|thanks|thank you|maybe|perhaps)[.! ]*$/i.test(content)) return false;
  const confidence = Number(item.confidence ?? 0);
  const importance = Number(item.importance ?? 0);
  return Number.isFinite(confidence) && confidence >= 0.75
    && Number.isFinite(importance) && importance >= 3 && importance <= 5;
}
function addModelMemories(state: RPState, items: any[]): void {
  for (const item of items.slice(0, 8)) {
    if (!validMemoryObservation(item)) continue;
    const content = item.content.replace(/\s+/g, " ").trim().slice(0, 1200);
    const fingerprint = normalizeMemoryContent(content);
    const duplicate = state.memories.some(memory => normalizeMemoryContent(memory.content) === fingerprint);
    if (duplicate) continue;
    state.memories.push({
      id: cryptoId(), layer: item.layer, content,
      importance: Math.round(Number(item.importance)),
      confidence: Number(item.confidence),
      createdAt: new Date().toISOString()
    });
  }
  state.memories = state.memories.slice(-MAX_MEMORIES);
}
function cryptoId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "rp_" + Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}
function secureSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}
function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(36);
}
function summarize(state: RPState, characterId: string, config: Config, query = ""): string {
  const character = ensureCharacter(state, characterId);
  const terms = new Set((query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).filter(term => term.length > 2));
  const memories = [...state.memories].map(memory => {
    const words = new Set((memory.content.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []));
    let overlap = 0;
    for (const term of terms) if (words.has(term)) overlap++;
    const recency = Date.parse(memory.createdAt) || 0;
    return { memory, score: overlap * 4 + memory.importance * 1.5 + recency / 1e15 };
  }).sort((a,b) => b.score - a.score).slice(0, Math.max(3, Math.min(20, config.memoryLimit || 12))).map(item => item.memory);
  const rules = state.rules.filter(r => r.enabled).sort((a,b) => a.priority - b.priority);
  return [
    "[RP-MEMORY: AUTHORITATIVE STORY STATE]",
    "World: " + state.world.name,
    "In-world date/time: Year " + state.world.year + ", Month " + state.world.month + ", Day " + state.world.day + " — " + String(state.world.hour).padStart(2,"0") + ":" + String(state.world.minute).padStart(2,"0") + " (" + state.world.timeOfDay + ")",
    "Character state: " + JSON.stringify(character),
    "Active rules: " + (rules.length ? rules.map(r => r.name + ": " + r.description).join(" | ") : "none"),
    "Important memories: " + (memories.length ? memories.map(m => "[" + m.layer + "] " + m.content).join(" | ") : "none"),
    "Pending rule proposals: " + state.pendingRules.length,
    "These values are canonical. Do not reset, contradict, or invent changes to them."
  ].join("\n").slice(0, Math.max(2500, Math.min(12000, config.contextLimit || 7000)));
}

export class Stage extends StageBase<InitState, ChatState, MessageState, Config> {
  private state: RPState;
  private characters: Record<string, any>;
  private config: Config;
  private initial: InitState | null;
  private chatState: ChatState;
  private lastUserMessage: Message | null = null;

  constructor(data: InitialData<InitState, ChatState, MessageState, Config>) {
    super(data);
    this.state = normalizeState(data.messageState, data.initState?.worldName || "Untitled World");
    // Clear the obsolete pre-self-configuring token error persisted by older Stage builds.
    if (this.state.remoteStatus === "CONFIG MISSING: private access token") {
      this.state.remoteStatus = "Not tested yet · send a message";
    }
    this.characters = data.characters || {};
    this.config = data.config || {};
    this.initial = data.initState || null;
    this.chatState = clone(data.chatState || {});
  }

  private ensureChatIdentity(): void {
    const shared = this.chatState.identity || {};
    const init = this.initial || { initializedAt: new Date().toISOString(), worldName: this.state.world.name };
    if (!init.bridgeSessionId) init.bridgeSessionId = shared.bridgeSessionId || this.state.bridgeSessionId || "chub_" + cryptoId();
    if (!init.remoteAccessToken || !/^[a-f0-9]{64}$/i.test(init.remoteAccessToken)) init.remoteAccessToken = shared.remoteAccessToken || this.state.remoteAccessToken || secureSessionToken();
    if (!init.remoteStoryId) init.remoteStoryId = shared.remoteStoryId || this.state.remoteStoryId || "chub_story_" + cryptoId();
    if (!init.remoteCharacterId) init.remoteCharacterId = shared.remoteCharacterId || this.state.remoteCharacterId || "chub_char_" + cryptoId();
    this.initial = init;
    this.chatState.identity = {
      bridgeSessionId: init.bridgeSessionId,
      remoteAccessToken: init.remoteAccessToken,
      remoteStoryId: init.remoteStoryId,
      remoteCharacterId: init.remoteCharacterId
    };
    this.state.bridgeSessionId = init.bridgeSessionId;
    this.state.remoteAccessToken = init.remoteAccessToken;
    this.state.remoteStoryId = init.remoteStoryId;
    this.state.remoteCharacterId = init.remoteCharacterId;
  }

  async load(): Promise<Partial<LoadResponse<InitState, ChatState, MessageState>>> {
    // Initialization State is persisted once per chat, across reloads and branches.
    this.ensureChatIdentity();
    return { success: true, error: null, initState: this.initial!, chatState: this.chatState, messageState: this.state };
  }

  async setState(state: MessageState): Promise<void> {
    if (state && state.schemaVersion === 1) this.state = normalizeState(state, this.state.world?.name || "Untitled World");
    this.ensureChatIdentity();
  }

  private targetCharacter(message: Message): string {
    // Chub IDs, not display names, define identity. Two cards may share a name.
    const promptId = String(message.promptForId || "").trim();
    if (promptId) return promptId;
    const anonymizedId = String(message.anonymizedId || "").trim();
    if (anonymizedId && this.characters[anonymizedId]) return anonymizedId;
    const bots = Object.entries(this.characters).filter(([, character]: [string, any]) => character?.is_bot || character?.isBot);
    if (bots.length === 1) return bots[0][0];
    // Never guess between multiple same-name bots; use a neutral chat-scoped key.
    return "default-character";
  }

  private remoteBaseUrl(): string {
    return "https://rp-memory-chub-bridge.lionteamstest.workers.dev";
  }

  private remoteEnabled(): boolean { return true; }

  private queueArchiveMessage(role: "user" | "assistant", message: Message, observations?: Array<{layer: Layer; content: string; importance: number; confidence: number}>, parentExternalMessageId?: string | null): string {
    this.ensureChatIdentity();
    const content = String(message.content || "");
    if (!content.trim()) return "";
    if (!this.state.archiveQueue) this.state.archiveQueue = [];
    const speakerId = role === "assistant"
      ? String(message.promptForId || message.anonymizedId || "unknown-speaker").trim().slice(0, 240)
      : "player";
    const suppliedId = String(message.anonymizedId || "").trim();
    const parent = parentExternalMessageId || "@latest";
    // Qualify by stable Chub speaker ID, content and parent. Display names never
    // participate, so two different bots with the same name cannot collide.
    const identity = "speaker:" + stableHash(speakerId) + ":" +
      (suppliedId ? suppliedId : "no-message-id") + ":content:" + stableHash(content) +
      ":parent:" + stableHash(parent);
    const externalMessageId = this.state.bridgeSessionId + ":" + role + ":" + identity;
    const existing = this.state.archiveQueue.find(item => item.externalMessageId === externalMessageId);
    if (existing) {
      if (observations?.length) existing.observations = observations;
      return externalMessageId;
    }
    this.state.archiveQueue.push({
      externalMessageId, role, content, parentExternalMessageId: parent, speakerId,
      ...(observations?.length ? { observations } : {})
    });
    return externalMessageId;
  }

  private async flushArchiveQueue(sessionId: string, maxItems = 4): Promise<number> {
    const queue = this.state.archiveQueue || [];
    let archived = 0;
    // Bound each sync batch; any remainder stays persisted for the next turn.
    while (queue.length && archived < maxItems) {
      const item = queue[0];
      const payload = {
        sessionId,
        externalMessageId: item.externalMessageId,
        role: item.role,
        content: item.content,
        ...(item.parentExternalMessageId ? { parentExternalMessageId: item.parentExternalMessageId } : {}),
        ...(item.speakerId ? { speakerId: item.speakerId } : {}),
        ...(item.observations?.length ? { observations: item.observations } : {})
      };
      let result: any;
      try {
        result = await this.remoteRequest("/api/chub/turn/commit", payload);
      } catch (error) {
        // Chub can reuse anonymized IDs after an edit. Recover the queued item
        // with a deterministic content-qualified ID instead of blocking the queue.
        if (!/HTTP 409:.*Message ID replayed with different content/i.test(String((error as any)?.message || error))) throw error;
        // New IDs already use this suffix; only legacy queued IDs need migration.
        if (/:content:[a-z0-9]+$/.test(item.externalMessageId)) throw error;
        item.externalMessageId = item.externalMessageId + ":content:" + stableHash(item.content);
        payload.externalMessageId = item.externalMessageId;
        result = await this.remoteRequest("/api/chub/turn/commit", payload);
      }
      if (Number.isFinite(Number(result.archivedMessages))) this.state.remoteArchivedMessages = Number(result.archivedMessages);
      if (Number.isFinite(Number(result.memoryCount))) this.state.remoteMemoryCount = Number(result.memoryCount);
      if (result.extraction) {
        const x = result.extraction;
        this.state.remoteExtractionStatus = x.status === "completed"
          ? (Number(x.acceptedCount || 0) + " useful fact(s) accepted from " + Number(x.extractedCount || 0) + " extracted")
          : x.status === "quota_wait" ? "Free daily extraction allowance reached; queued for next day"
          : x.status === "idle" ? "No durable fact in this turn"
          : x.status === "error" ? "Extraction retry queued: " + String(x.message || "temporary error")
          : "Extraction: " + x.status;
      }
      queue.shift();
      archived++;
    }
    this.state.archiveQueue = queue;
    return archived;
  }

  private async remoteRequest(path: string, payload: any): Promise<any> {
    const base = this.remoteBaseUrl();
    const legacyToken = path === "/api/chub/session/open" ? this.config.remoteMemoryToken : "";
    const accessToken = legacyToken || this.state.remoteAccessToken || "";
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + accessToken },
      body: JSON.stringify(payload),
      // Keep optional remote memory from holding up a roleplay turn for too long.
      signal: AbortSignal.timeout(path === "/api/chub/turn/context" ? 8000 : 5000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error("HTTP " + response.status + (detail ? ": " + detail.slice(0,180) : ""));
    }
    const result = await response.json();
    if (result?.workerVersion) this.state.remoteWorkerVersion = String(result.workerVersion).slice(0, 80);
    return result;
  }

  private async openRemoteSession(characterId: string): Promise<string> {
    this.ensureChatIdentity();
    const character = this.characters[characterId] || {};
    // Preserve the legacy identity once, then keep it stable across card metadata edits.
    // This also keeps existing chats bound to the same remote session after the upgrade.
    // New chats receive independent 128-bit random namespace IDs. Existing IDs are
    // preserved so previously archived sessions remain attached and are never orphaned.
    const remoteStoryId = this.state.remoteStoryId!;
    const remoteCharacterId = this.state.remoteCharacterId!;
    try {
      const result = await this.remoteRequest("/api/chub/session/open", {
        externalSessionId: this.state.bridgeSessionId,
        clientToken: this.state.remoteAccessToken,
        storyId: remoteStoryId,
        characterId: remoteCharacterId,
        title: this.state.world.name,
        story: { title: this.state.world.name, description: character.scenario || "", genre: "Roleplay", setting: character.description || "" },
        character: { name: character.name || "Chub character", description: [character.personality, character.description, character.scenario].filter(Boolean).join("\n") }
      });
      return result.id;
    } catch (error) {
      if (!/HTTP 401/.test(String((error as any)?.message || error))) throw error;
      // Never silently rotate a session on an auth mismatch: that made a reload
      // look like a successful empty memory reset. Preserve the old identity and
      // surface the failure so the user can recover or explicitly start a new chat.
      this.state.remoteStatus = "SESSION AUTH ERROR · saved remote history preserved; no replacement session was created";
      throw error;
    }
  }

  async beforePrompt(userMessage: Message): Promise<Partial<StageResponse<ChatState, MessageState>>> {
    this.ensureChatIdentity();
    const characterId = this.targetCharacter(userMessage);
    this.lastUserMessage = userMessage;
    // Raw transcript archival is unconditional: queue the user's exact message before any optional memory extraction.
    this.state = evaluateRules(this.state, characterId);
    const command = userMessage.content.trim().toLowerCase();
    let modifiedMessage: string | null = null;
    let systemMessage: string | null = null;
    if (command === "/rp approve") {
      const approved = this.state.pendingRules.map(rule => ({ ...rule, enabled: true }));
      this.state.rules.push(...approved);
      this.state.pendingRules = [];
      this.state = evaluateRules(this.state, characterId);
      modifiedMessage = "Continue the roleplay naturally. The player has approved the pending world rules.";
      systemMessage = "RP Memory: " + approved.length + " rule proposal(s) activated.";
    } else if (command === "/rp status") {
      modifiedMessage = "Continue the roleplay naturally without treating the status command as story dialogue.";
    }
    let directions = summarize(this.state, characterId, this.config, userMessage.content) + [
      "",
      "[RP-MEMORY UPDATE PROTOCOL]",
      "The complete user and assistant transcript is archived automatically by the Stage; this block is OPTIONAL enrichment only and is never required to save messages.",
      "After your normal story response, append one machine-readable block only if a persistent fact, event, state change, elapsed in-world time, or rule proposal is clearly established:",
      "<rp_memory_update>{\"event\":\"brief confirmed event or omit\",\"timeAdvanceMinutes\":30,\"memories\":[{\"layer\":\"episodic\",\"content\":\"confirmed durable fact\",\"importance\":3,\"confidence\":0.9}],\"statePatch\":[{\"path\":\"character.level\",\"op\":\"increment\",\"value\":1,\"reason\":\"explicit level-up\}],\"proposedRules\":[]}</rp_memory_update>",
      "Allowed memory layers: " + LAYERS.join(", ") + ".",
      "Allowed state operations: set, increment, decrement, add, remove. Allowed state roots: character. and world.",
      "Memory quality rules: store only durable facts, stable preferences, identity details, relationship changes, world canon, causal knowledge, and consequential events. Each memory must be one atomic fact, understandable without the chat transcript, with exact names and relevant time/context.",
      "Never store greetings, filler, transient actions, speculative guesses, hypothetical events, duplicate facts, narration copied verbatim, or the whole player/character message. Do not infer consent, feelings, promises, or relationship changes unless explicitly established.",
      "Use the correct layer. confidence must be at least 0.75 and importance 3-5. If uncertain, omit it. Prefer 1-3 high-quality facts over many weak ones. Keep facts concise but specific.",
      "Set timeAdvanceMinutes only when elapsed in-world time is explicit; do not guess. Only patch state when the story explicitly establishes a change. New rules remain proposals until /rp approve.",
      "If no persistent update is warranted, do not emit a block."
    ].join("\n");
    {
      const priorBranchHead = this.state.branchHeadExternalMessageId || "@latest";
      try {
        const sessionId = await this.openRemoteSession(characterId);
        // Extraction is defined over completed turns, so the current user message does
        // not need a synchronous archive before retrieval. Archive both roles after
        // the reply; never let a growing transcript backlog stall prompt generation.
        const hasLocalBacklog = (this.state.archiveQueue || []).some(item => item.role === "assistant");
        const context = await this.remoteRequest("/api/chub/turn/context", {
          sessionId, query: userMessage.content, limit: this.config.memoryLimit || 12,
          povCharacterId: characterId, branchHeadExternalMessageId: priorBranchHead
        });
        // A queued local turn may be newer than the server's last committed
        // head. Never replace that in-flight branch pointer during reconnect.
        if (context.branchHeadExternalMessageId && !(this.state.archiveQueue || []).length) {
          this.state.branchHeadExternalMessageId = String(context.branchHeadExternalMessageId);
        }
        this.state.remoteExtractionMetrics = context.extractionMetrics || this.state.remoteExtractionMetrics;
        const memoryReady = !hasLocalBacklog && context.memoryFreshness?.ready !== false;
        const memories = memoryReady ? (context.memories || []).filter((m: any) => Number(m.confidence ?? 0) >= 0.35) : [];
        if (hasLocalBacklog || (context.memoryFreshness && context.memoryFreshness.ready === false)) {
          directions += "\n\n[RP MEMORY FRESHNESS WARNING] Some recent transcript messages or extraction jobs are still syncing. Do not assume unprocessed details are remembered; rely only on visible current-chat evidence and previously verified canonical memories. If a past detail is absent, say you are unsure rather than inventing it.";
          this.state.remoteExtractionStatus = "Memory sync incomplete · " + (hasLocalBacklog ? (this.state.archiveQueue || []).length + " transcript message(s) queued · " : "") + Number(context.memoryFreshness?.pending || 0) + " extraction pending · " + Number(context.memoryFreshness?.processing || 0) + " processing · " + Number(context.memoryFreshness?.failedRecent || 0) + " recent failed";
        } else if (context.memoryFreshness) {
          this.state.remoteExtractionStatus = "Memory up to date · " + Number(context.memoryFreshness.processed || 0) + " extraction job(s) processed";
        }
        if (Number.isFinite(Number(context.memoryCount))) this.state.remoteMemoryCount = Number(context.memoryCount);
        if (Number.isFinite(Number(context.archivedMessages))) this.state.remoteArchivedMessages = Number(context.archivedMessages);
        if (memories.length) directions += "\n\n[RP MEMORY SERVER — RETRIEVED CANONICAL FACTS; RESPECT CHARACTER POV]\n" + memories.map((m: any) => "[" + m.layer + "; confidence " + m.confidence + "] " + m.content).join("\n");
        const activeSummary = memoryReady ? String(context.activeSummary || "").trim().slice(0, 3200) : "";
        if (activeSummary) directions += "\n\n[RP MEMORY — ACTIVE CANONICAL PROFILE]\n" + activeSummary;
        const memoryEntities = memoryReady && Array.isArray(context.entities) ? context.entities.slice(0, 10) : [];
        if (memoryEntities.length) directions += "\n\n[RP MEMORY — ENTITY INDEX]\n" + memoryEntities.map((entity: any) => entity.name + " (" + entity.type + ")").join(", ");
        const memoryConcepts = memoryReady && Array.isArray(context.concepts) ? context.concepts.slice(0, 10) : [];
        if (memoryConcepts.length) directions += "\n\n[RP MEMORY — CONCEPT INDEX]\n" + memoryConcepts.map((concept: any) => concept.name).join(", ");
        const graphRelations = memoryReady && Array.isArray(context.relations) ? context.relations.slice(0, 8) : [];
        if (graphRelations.length) directions += "\n\n[RP MEMORY GRAPH — RELATIONSHIPS & TEMPORAL CANON]\n" + graphRelations.map((r: any) =>
          "[" + String(r.status || "active") + (r.valid_from ? "; since " + r.valid_from : "") + (r.valid_to ? "; until " + r.valid_to : "") + "; confidence " + r.confidence + "] " + r.subject + " " + r.predicate + " " + r.object_value
        ).join("\n") + "\nTreat conflicted relations as uncertain; superseded relations are historical only and never current canon.";
        // Transcript sync runs after the model has answered, never on the critical prompt path.
        this.state.remoteStatus = "CONNECTED · " + this.state.remoteArchivedMessages + " messages archived · " + this.state.remoteMemoryCount + " long-term memories · " + this.state.remoteExtractionStatus + (this.state.remoteMigrationNotice ? " · " + this.state.remoteMigrationNotice : "");
      } catch (error) {
        const detail = String((error as any)?.message || error).slice(0,120);
        this.state.remoteStatus = "OFFLINE · local roleplay continues · transcript sync queued" + (detail ? " (" + detail + ")" : "");
        console.warn("RP Memory remote retrieval unavailable; continuing with local chat state.", error);
        // Do not inject infrastructure failures into the character's prompt.
      }
    }
    // Archive the player turn only after asking the server to recover a missing
    // branch head. If offline, @latest is resolved by the server on the next sync.
    const userParent = this.state.branchHeadExternalMessageId || "@latest";
    this.state.branchHeadExternalMessageId = this.queueArchiveMessage("user", userMessage, undefined, userParent);
    directions += "\n\n[RP MEMORY GROUNDING & UNCERTAINTY POLICY]\nTreat retrieved memories, active profile and explicit current-chat events as the only established continuity evidence. Never invent a past event, promise, relationship, possession, identity or world fact to fill a gap. Use only details directly entailed by the evidence: do not embellish a retrieved fact with an unrecorded origin, owner, history, cause, mechanism, physical detail, ability or consequence. For example, knowing that a character rubs a worn compass edge does not establish who gave it to them or whether its needle works. If the requested detail is absent or the graph marks it conflicted, clearly express uncertainty and ask for clarification instead of presenting a guess as canon. Distinguish what a character knows from what exists in the world.";
    if (command === "/rp status") {
      const character = ensureCharacter(this.state, characterId);
      systemMessage = "RP Memory status — Level " + character.level
        + "; powers: " + character.powers.join(", ")
        + "; world time: " + this.state.world.timeOfDay
        + "; local memories: " + this.state.memories.length
        + "; remote long-term memories: " + (this.state.remoteMemoryCount || 0)
        + "; archived messages: " + (this.state.remoteArchivedMessages || 0)
        + "; pending transcript sync: " + (this.state.archiveQueue?.length || 0)
        + "; pending rules: " + this.state.pendingRules.length
        + "; server: " + (this.state.remoteStatus || "not tested yet") + ".";
    }
    return { stageDirections: directions, messageState: this.state, modifiedMessage, systemMessage, chatState: this.chatState, error: null };
  }

  async afterResponse(botMessage: Message): Promise<Partial<StageResponse<ChatState, MessageState>>> {
    this.ensureChatIdentity();
    const characterId = this.targetCharacter(botMessage);
    const parsed = parseUpdate(botMessage.content || "");
    const assistantParent = this.state.branchHeadExternalMessageId || "@latest";
    this.state.branchHeadExternalMessageId = this.queueArchiveMessage("assistant", botMessage,
      (Array.isArray(parsed.update?.memories) ? parsed.update.memories : []).filter(validMemoryObservation).slice(0,8),
      assistantParent);
    if (this.remoteEnabled() && this.state.bridgeSessionId) {
      try {
        const sessionId = await this.openRemoteSession(characterId);
        await this.flushArchiveQueue(sessionId, 2);
        this.state.remoteStatus = "CONNECTED · " + this.state.remoteArchivedMessages + " messages archived · " + this.state.remoteMemoryCount + " long-term memories · " + this.state.remoteExtractionStatus + (this.state.remoteMigrationNotice ? " · " + this.state.remoteMigrationNotice : "");
      } catch (error) {
        this.state.remoteStatus = "ERROR: " + String((error as any)?.message || error).slice(0,180);
        console.warn("RP Memory remote archival failed; Chub messageState remains the local fallback.", error);
      }
    }
    if (parsed.update && typeof parsed.update === "object") this.state = applyModelUpdate(this.state, parsed.update, characterId);
    this.state = evaluateRules(this.state, characterId);
    return {
      stageDirections: null,
      messageState: this.state,
      modifiedMessage: parsed.update ? parsed.clean : null,
      systemMessage: null,
      chatState: this.chatState,
      error: null
    };
  }

  render(): ReactElement {
    const character = this.state.characters[Object.keys(this.state.characters)[0]] || { level: 1, powers: [] };
    const serverStatus = this.state.remoteStatus || (this.remoteEnabled() ? "Not tested yet · send a message" : "Configuration missing");
    const connected = serverStatus.includes("CONNECTED");
    const card: React.CSSProperties = {
      boxSizing: "border-box", width: "100%", maxWidth: "100%", padding: 14,
      color: "#e8edf7", background: "linear-gradient(145deg,#172235 0%,#101827 100%)",
      border: "1px solid rgba(148,163,184,.24)", borderRadius: 14,
      boxShadow: "0 8px 24px rgba(0,0,0,.18)", fontFamily: "Inter,system-ui,sans-serif",
      fontSize: 13, lineHeight: 1.45, overflowWrap: "anywhere"
    };
    const metric: React.CSSProperties = {
      minWidth: 0, padding: "9px 10px", borderRadius: 10,
      background: "rgba(255,255,255,.055)", border: "1px solid rgba(148,163,184,.13)"
    };
    const muted: React.CSSProperties = { color: "#a9b8cc", fontSize: 11 };
    const value: React.CSSProperties = { color: "#f8fafc", fontSize: 19, fontWeight: 700, lineHeight: 1.2, marginTop: 3 };
    return <section style={card}>
      <header style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",marginBottom:12}}>
        <div>
          <div style={{fontSize:16,fontWeight:750,letterSpacing:".01em"}}>RP Memory</div>
          <div style={{...muted,marginTop:2}}>Persistent roleplay memory · Active</div>
        </div>
        <span style={{display:"inline-flex",alignItems:"center",gap:6,padding:"5px 9px",borderRadius:999,
          color:connected?"#86efac":"#fcd34d",background:connected?"rgba(34,197,94,.12)":"rgba(245,158,11,.12)",
          border:"1px solid "+(connected?"rgba(34,197,94,.28)":"rgba(245,158,11,.28)"),fontSize:11,fontWeight:700}}>
          <span style={{width:7,height:7,borderRadius:"50%",background:connected?"#4ade80":"#fbbf24"}} />
          {connected ? "SERVER CONNECTED" : "CHECK CONNECTION"}
        </span>
      </header>
      <div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:8}}>
        <div style={metric}><div style={muted}>LEVEL</div><div style={value}>{character.level}</div></div>
        <div style={metric}><div style={muted}>POWERS</div><div style={value}>{character.powers?.length || 0}</div></div>
        <div style={metric}><div style={muted}>ARCHIVED MESSAGES</div><div style={value}>{this.state.remoteArchivedMessages || 0}</div></div>
        <div style={metric}><div style={muted}>LONG-TERM MEMORIES</div><div style={value}>{this.state.remoteMemoryCount || 0}</div></div>
      </div>
      <div style={{marginTop:11,padding:"10px 11px",borderRadius:10,background:"rgba(2,6,23,.28)"}}>
        <div style={{fontWeight:650,marginBottom:5}}>World state</div>
        <div style={{color:"#cbd5e1"}}>{this.state.world.name}</div>
        <div style={muted}>Year {this.state.world.year} · Month {this.state.world.month} · Day {this.state.world.day} · {String(this.state.world.hour).padStart(2,"0")}:{String(this.state.world.minute).padStart(2,"0")} · {this.state.world.timeOfDay}</div>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:8,marginTop:8}}>
        <div style={metric}><div style={muted}>LOCAL MEMORIES</div><div style={{fontWeight:650,marginTop:3}}>{this.state.memories.length}</div></div>
        <div style={metric}><div style={muted}>PENDING SYNC</div><div style={{fontWeight:650,marginTop:3}}>{this.state.archiveQueue?.length || 0}</div></div>
        <div style={metric}><div style={muted}>ACTIVE RULES</div><div style={{fontWeight:650,marginTop:3}}>{this.state.rules.filter(r=>r.enabled).length}</div></div>
        <div style={metric}><div style={muted}>PENDING RULES</div><div style={{fontWeight:650,marginTop:3}}>{this.state.pendingRules.length}</div></div>
      </div>
      <div style={{marginTop:11}}>
        <div style={{fontWeight:650,marginBottom:3}}>Memory extraction</div>
        <div style={{...muted,fontSize:12}}>{this.state.remoteExtractionStatus || "Waiting for archived turns"}</div>
        {(this.state.remoteExtractionMetrics?.sampleCount ?? 0) > 0 && <div style={{...muted,fontSize:11,marginTop:5}}>
          Recent average ({this.state.remoteExtractionMetrics!.sampleCount} jobs): total {(this.state.remoteExtractionMetrics!.avgTotalMs / 1000).toFixed(1)}s · queue {(this.state.remoteExtractionMetrics!.avgQueueWaitMs / 1000).toFixed(1)}s · extractor {(this.state.remoteExtractionMetrics!.avgExtractorMs / 1000).toFixed(1)}s · checker {(this.state.remoteExtractionMetrics!.avgCheckerMs / 1000).toFixed(1)}s
        </div>}
      </div>
      <div style={{marginTop:10,paddingTop:9,borderTop:"1px solid rgba(148,163,184,.18)"}}>
        <div style={{...muted,fontSize:12}}><strong style={{color:"#cbd5e1"}}>Server:</strong> {serverStatus}</div>
        <div style={{...muted,marginTop:7}}>Commands: <code style={{color:"#bfdbfe"}}>/rp status</code> · <code style={{color:"#bfdbfe"}}>/rp approve</code></div>
      </div>
      <div style={{marginTop:8,textAlign:"right",fontSize:9,lineHeight:1.2,color:"#718096",letterSpacing:".02em"}}>Stage v{STAGE_VERSION} · Bridge v{this.state.remoteWorkerVersion || "checking"}</div>
    </section>;
  }
}