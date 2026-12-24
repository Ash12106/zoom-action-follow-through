/**
 * Parse one captured line from a meeting transcript or chat.
 *
 * Accepted shapes:
 *   ACTION: Ship the pricing page | owner: Ash | due: 2026-12-30 | decision: Launch v1 pricing
 *   ACTION: Ship the pricing page @Ash due:2026-12-30
 *
 * Returns { title, decision, owner, due } ready for captureActionItem,
 * or null when the line is not an action line. Missing owner or due is
 * left as null here; captureActionItem rejects it with a clear error
 * rather than the parser guessing.
 */
export function parseActionLine(line) {
  if (typeof line !== "string") return null;
  const match = line.trim().match(/^ACTION:\s*(.+)$/i);
  if (!match) return null;

  const parts = match[1].split("|").map((part) => part.trim());
  let title = parts[0];
  let owner = null;
  let due = null;
  let decision = null;

  for (const part of parts.slice(1)) {
    const field = part.match(/^(owner|due|decision)\s*:\s*(.+)$/i);
    if (!field) continue;
    const value = field[2].trim();
    if (field[1].toLowerCase() === "owner") owner = value;
    if (field[1].toLowerCase() === "due") due = value;
    if (field[1].toLowerCase() === "decision") decision = value;
  }

  // Shorthand inside the title segment: @Name and due:YYYY-MM-DD
  const atOwner = title.match(/@([\w.-]+)/);
  if (atOwner && owner === null) {
    owner = atOwner[1];
    title = title.replace(atOwner[0], "").trim();
  }
  const inlineDue = title.match(/\bdue:\s*(\d{4}-\d{2}-\d{2})\b/i);
  if (inlineDue && due === null) {
    due = inlineDue[1];
    title = title.replace(inlineDue[0], "").trim();
  }
  title = title.replace(/\s+/g, " ").trim();

  return { title, decision: decision ?? title, owner, due };
}

/** Parse every ACTION line in a transcript block; other lines are ignored. */
export function parseTranscript(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  return text
    .split("\n")
    .map(parseActionLine)
    .filter((parsed) => parsed !== null);
}
