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
  remoteStatus?: string;
  queuedRemoteObservations?: Array<{layer: Layer; content: string; importance: number; confidence: number}>;
};

type Config = { memoryLimit?: number; contextLimit?: number; showStatus?: boolean; remoteMemoryUrl?: string; remoteMemoryToken?: string };
type InitState = { initializedAt: string; worldName: string };
type ChatState = { note?: string };
type MessageState = RPState;

const LAYERS: Layer[] = ["core", "character", "relationship", "story", "semantic", "episodic", "world_lore"];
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
  if (Array.isArray(update.memories)) {
    for (const item of update.memories.slice(0,8)) {
      if (!LAYERS.includes(item.layer) || typeof item.content !== "string" || !item.content.trim()) continue;
      next.memories.push({ id: cryptoId(), layer: item.layer, content: item.content.trim().slice(0,1600), importance: Math.max(1,Math.min(5,Number(item.importance || 3))), confidence: Math.max(0,Math.min(1,Number(item.confidence ?? 0.8))), createdAt: new Date().toISOString() });
    }
    next.memories = next.memories.slice(-MAX_MEMORIES);
  }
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
function inferMemoryLayer(content: string): Layer {
  const text = content.toLowerCase();
  if (/\\b(love|hate|trust|betray|relationship|married|dating|friendship|jealous|forgive|promised to|fell in love)\\b/.test(text)) return "relationship";
  if (/\\b(world|kingdom|empire|village|city|guild|faction|magic system|ancient|history|prophecy|religion|culture|territory)\\b/.test(text)) return "world_lore";
  if (/\\b(name is|is named|personality|appearance|height|hair|eyes|wears|occupation|background|born in|age is)\\b/.test(text)) return "character";
  if (/\\b(always|never|prefers|favorite|allergic|fear of|goal is|wants to|needs to|cannot stand)\\b/.test(text)) return "core";
  if (/\\b(discovered|revealed|learned that|realized|means that|is caused by|works by|rule is)\\b/.test(text)) return "semantic";
  if (/\\b(then|after|before|yesterday|today|last night|arrived|left|met|fought|saved|lost|won|escaped|found)\\b/.test(text)) return "story";
  return "episodic";
}
function captureAutomaticMemory(state: RPState, requestedLayer: Layer, rawContent: string, importance = 2): void {
  const content = String(rawContent || "").replace(/<rp_memory_update>[\\s\\S]*?<\\/rp_memory_update>/gi, "").replace(/\\s+/g, " ").trim();
  if (content.length < 45 || /^(hi|hello|hey|ok|okay|thanks|thank you)[.! ]*$/i.test(content)) return;
  const excerpt = content.slice(0, 900);
  const layer = requestedLayer === "episodic" ? inferMemoryLayer(excerpt) : requestedLayer;
  const fingerprint = excerpt.toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, " ").slice(0, 180).trim();
  const exists = state.memories.some(memory => memory.content.toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, " ").slice(0, 180).trim() === fingerprint);
  if (!exists) {
    state.memories.push({ id: cryptoId(), layer, content: excerpt, importance, confidence: 0.65, createdAt: new Date().toISOString() });
    state.memories = state.memories.slice(-MAX_MEMORIES);
  }
  state.queuedRemoteObservations = [...(state.queuedRemoteObservations || [])];
  const queued = state.queuedRemoteObservations.some(item => item.content.toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, " ").slice(0, 180).trim() === fingerprint);
  if (!queued) state.queuedRemoteObservations.push({ layer, content: excerpt, importance, confidence: 0.65 });
  state.queuedRemoteObservations = state.queuedRemoteObservations.slice(-12);
}
function cryptoId(): string { return "rp_" + Math.random().toString(36).slice(2,12); }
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
  private lastUserMessage: Message | null = null;
  private currentBridgeTurnId = "";

  constructor(data: InitialData<InitState, ChatState, MessageState, Config>) {
    super(data);
    this.state = clone(data.messageState || initialState(data.initState?.worldName || "Untitled World"));
    this.characters = data.characters || {};
    this.config = data.config || {};
    this.initial = data.initState || null;
  }

  async load(): Promise<Partial<LoadResponse<InitState, ChatState, MessageState>>> {
    // Canonical local state is deliberately scoped to Chub's persisted chat/branch messageState.
    // Do not sync the whole RPState through user-wide storage: that can leak one story into another.
    const initState = this.initial || { initializedAt: new Date().toISOString(), worldName: this.state.world.name };
    this.initial = initState;
    return { success: true, error: null, initState, chatState: null, messageState: this.state };
  }

  async setState(state: MessageState): Promise<void> {
    if (state && state.schemaVersion === 1) this.state = clone(state);
  }

  private targetCharacter(message: Message): string {
    if (message.promptForId && this.characters[message.promptForId]) return message.promptForId;
    const bot = Object.entries(this.characters).find(([, character]: [string, any]) => character?.is_bot || character?.isBot);
    return bot?.[0] || Object.keys(this.characters)[0] || "default-character";
  }

  private remoteEnabled(): boolean { return !!(this.config.remoteMemoryUrl && this.config.remoteMemoryToken); }

  private async remoteRequest(path: string, payload: any): Promise<any> {
    const base = String(this.config.remoteMemoryUrl || "").replace(/\/+$/, "");
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + this.config.remoteMemoryToken },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error("HTTP " + response.status + (detail ? ": " + detail.slice(0,180) : ""));
    }
    return response.json();
  }

  private async openRemoteSession(characterId: string): Promise<string> {
    if (!this.remoteEnabled()) return "";
    if (!this.state.bridgeSessionId) this.state.bridgeSessionId = "chub_" + cryptoId();
    const character = this.characters[characterId] || {};
    const signature = [character.name, character.personality, character.scenario, character.description].join("|");
    const remoteStoryId = "chub_story_" + stableHash(this.state.bridgeSessionId + "|" + this.state.world.name + "|" + signature);
    const remoteCharacterId = "chub_char_" + stableHash(remoteStoryId + "|" + (signature || characterId));
    const result = await this.remoteRequest("/api/chub/session/open", {
      externalSessionId: this.state.bridgeSessionId,
      storyId: remoteStoryId,
      characterId: remoteCharacterId,
      title: this.state.world.name,
      story: { title: this.state.world.name, description: character.scenario || "", genre: "Roleplay", setting: character.description || "" },
      character: { name: character.name || "Chub character", description: [character.personality, character.description, character.scenario].filter(Boolean).join("\n") }
    });
    return result.id;
  }

  async beforePrompt(userMessage: Message): Promise<Partial<StageResponse<ChatState, MessageState>>> {
    const characterId = this.targetCharacter(userMessage);
    this.lastUserMessage = userMessage;
    // Automatically retain meaningful player turns as episodic memory.
    captureAutomaticMemory(this.state, "episodic", "Player: " + userMessage.content, 2);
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
      const character = ensureCharacter(this.state, characterId);
      systemMessage = "RP Memory status — Level " + character.level + "; powers: " + character.powers.join(", ") + "; world time: " + this.state.world.timeOfDay + "; memories: " + this.state.memories.length + "; pending rules: " + this.state.pendingRules.length + ".";
    }
    let directions = summarize(this.state, characterId, this.config, userMessage.content) + [
      "",
      "[RP-MEMORY UPDATE PROTOCOL]",
      "After your normal story response, append one machine-readable block only if a persistent fact, event, state change, elapsed in-world time, or rule proposal is clearly established:",
      "<rp_memory_update>{\"event\":\"brief confirmed event or omit\",\"timeAdvanceMinutes\":30,\"memories\":[{\"layer\":\"episodic\",\"content\":\"confirmed durable fact\",\"importance\":3,\"confidence\":0.9}],\"statePatch\":[{\"path\":\"character.level\",\"op\":\"increment\",\"value\":1,\"reason\":\"explicit level-up\}],\"proposedRules\":[]}</rp_memory_update>",
      "Allowed memory layers: " + LAYERS.join(", ") + ".",
      "Allowed state operations: set, increment, decrement, add, remove. Allowed state roots: character. and world.",
      "Set timeAdvanceMinutes only when the story explicitly establishes elapsed in-world time; do not guess. Only update level, powers, stats, relationships, inventory, world date/time, or rules when the story explicitly establishes the change. Do not invent progress. New rules go into proposals and remain inactive until the user sends /rp approve.",
      "If no persistent update is warranted, do not emit a block."
    ].join("\n");
    if (!this.remoteEnabled()) {
      this.state.remoteStatus = !this.config.remoteMemoryUrl ? "CONFIG MISSING: server URL" : "CONFIG MISSING: private access token";
    }
    if (this.remoteEnabled()) {
      try {
        const sessionId = await this.openRemoteSession(characterId);
        this.currentBridgeTurnId = String(userMessage.anonymizedId || this.state.events.length + ":" + Date.now());
        const context = await this.remoteRequest("/api/chub/turn/context", { sessionId, query: userMessage.content, limit: this.config.memoryLimit || 12, povCharacterId: characterId });
        const memories = (context.memories || []).filter((m: any) => Number(m.confidence ?? 0) >= 0.35);
        if (memories.length) directions += "\n\n[RP MEMORY SERVER — RETRIEVED CANONICAL FACTS; RESPECT CHARACTER POV]\n" + memories.map((m: any) => "[" + m.layer + "; confidence " + m.confidence + "] " + m.content).join("\n");
        const archived = await this.remoteRequest("/api/chub/turn/commit", { sessionId, externalMessageId: sessionId + ":user:" + this.currentBridgeTurnId, role: "user", content: userMessage.content });
        this.state.remoteStatus = "CONNECTED · user message archived · " + (memories.length ? memories.length + " memories retrieved" : "no accepted memories yet");
      } catch (error) {
        this.state.remoteStatus = "ERROR: " + String((error as any)?.message || error).slice(0,180);
        console.warn("RP Memory remote retrieval unavailable; using Chub messageState fallback.", error);
        systemMessage = (systemMessage ? systemMessage + "\n" : "") + "RP Memory server error: " + this.state.remoteStatus;
      }
    }
    return { stageDirections: directions, messageState: this.state, modifiedMessage, systemMessage, chatState: null, error: null };
  }

  async afterResponse(botMessage: Message): Promise<Partial<StageResponse<ChatState, MessageState>>> {
    const characterId = this.targetCharacter(botMessage);
    const parsed = parseUpdate(botMessage.content || "");
    // Fallback capture keeps meaningful character turns even when the model omits the optional update tag.
    captureAutomaticMemory(this.state, "episodic", "Character: " + (parsed.clean || botMessage.content || ""), 2);
    if (this.remoteEnabled() && this.state.bridgeSessionId) {
      try {
        const sessionId = await this.openRemoteSession(characterId);
        await this.remoteRequest("/api/chub/turn/commit", {
          sessionId,
          externalMessageId: sessionId + ":assistant:" + String(botMessage.anonymizedId || this.currentBridgeTurnId),
          role: "assistant",
          content: parsed.clean || botMessage.content || "",
          observations: [...(Array.isArray(parsed.update?.memories) ? parsed.update.memories : []), ...(this.state.queuedRemoteObservations || [])].slice(0,12)
        });
        this.state.remoteStatus = "CONNECTED · assistant message archived · " + ((parsed.update?.memories?.length || 0) + (this.state.queuedRemoteObservations?.length || 0)) + " observation(s) submitted";
        this.state.queuedRemoteObservations = [];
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
      chatState: null,
      error: null
    };
  }

  render(): ReactElement {
    const character = this.state.characters[Object.keys(this.state.characters)[0]] || { level: 1, powers: [] };
    return <div style={{fontFamily:"system-ui",padding:12,color:"white",background:"#151b25",borderRadius:10}}>
      <strong>RP Memory · Active</strong>
      <div>World: {this.state.world.name}</div>
      <div>In-world time: Y{this.state.world.year} M{this.state.world.month} D{this.state.world.day} · {String(this.state.world.hour).padStart(2,"0")}:{String(this.state.world.minute).padStart(2,"0")} · {this.state.world.timeOfDay}</div>
      <div>Level: {character.level} · Powers: {character.powers?.length || 0} · Local memories: {this.state.memories.length}</div>
      <div>Active rules: {this.state.rules.filter(r=>r.enabled).length} · Pending rule proposals: {this.state.pendingRules.length}</div>
      <div style={{fontSize:12,opacity:0.85,marginTop:4}}>Server: {this.state.remoteStatus || (this.remoteEnabled() ? "Not tested yet · send a message" : "Configuration missing")}</div>
      <small>Automatic episodic capture is on · Commands: /rp status · /rp approve</small>
    </div>;
  }
}
