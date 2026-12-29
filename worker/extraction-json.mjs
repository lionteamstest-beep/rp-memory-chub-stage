export function parseExtractorJson(output) {
  let text = String(output || "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = text.indexOf("{");
  if (start < 0) throw new Error("AI extractor output is incomplete JSON");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, index + 1));
    }
  }
  throw new Error("AI extractor output is incomplete JSON");
}

// Extract only from the selected message's parent chain. This mirrors Chub's
// swipe/jump graph instead of mixing facts from sibling generations.
export const EXTRACTION_TRANSCRIPT_SQL =
  "WITH RECURSIVE lineage(id,parent_message_id,depth) AS (" +
  " SELECT id,parent_message_id,0 FROM messages WHERE id=? AND conversation_id=?" +
  " UNION ALL SELECT parent.id,parent.parent_message_id,lineage.depth+1 FROM messages parent" +
  " JOIN lineage ON parent.id=lineage.parent_message_id WHERE lineage.depth<5000" +
  ") SELECT messages.id,messages.role,messages.content,messages.speaker_id,lineage.depth" +
  " FROM messages JOIN lineage ON lineage.id=messages.id ORDER BY lineage.depth DESC LIMIT 12";

export const LEGACY_EXTRACTION_TRANSCRIPT_SQL =
  "SELECT id,role,content,speaker_id FROM messages WHERE conversation_id=? AND id<=? ORDER BY id DESC LIMIT 12";

export function formatExtractionTranscript(rows) {
  return [...rows].reverse().map(row =>
    "[MESSAGE_ID=" + Number(row.id || 0) + "][" + (row.role === "assistant" ? "CHARACTER" : "PLAYER") +
    (row.speaker_id ? "; SPEAKER_ID=" + String(row.speaker_id).slice(0, 120) : "") +
    "]: " + String(row.content || "").slice(0, 4000)
  ).join("\n").slice(-20000);
}

export function hasExactEvidence(item, rows) {
  const messageId = Number(item?.evidenceMessageId);
  const quote = String(item?.evidenceQuote || "").trim();
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || quote.length < 12) return false;
  const source = (Array.isArray(rows) ? rows : []).find(row => Number(row.id) === messageId);
  return !!source && String(source.content || "").includes(quote);
}
