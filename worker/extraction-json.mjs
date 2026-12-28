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

export const EXTRACTION_TRANSCRIPT_SQL =
  "SELECT id,role,content FROM messages WHERE conversation_id=? AND id<=? ORDER BY id DESC LIMIT 12";

export function formatExtractionTranscript(rows) {
  return [...rows].reverse().map(row =>
    "[MESSAGE_ID=" + Number(row.id || 0) + "][" + (row.role === "assistant" ? "CHARACTER" : "PLAYER") + "]: " + String(row.content || "").slice(0, 4000)
  ).join("\n").slice(-20000);
}

export function hasExactEvidence(item, rows) {
  const messageId = Number(item?.evidenceMessageId);
  const quote = String(item?.evidenceQuote || "").trim();
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || quote.length < 12) return false;
  const source = (Array.isArray(rows) ? rows : []).find(row => Number(row.id) === messageId);
  return !!source && String(source.content || "").includes(quote);
}
