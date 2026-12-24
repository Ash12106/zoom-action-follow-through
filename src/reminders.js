const HOUR_MS = 60 * 60 * 1000;

function toMs(value, field) {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (Number.isNaN(ms)) throw new TypeError(`${field} must be a valid date, got: ${value}`);
  return ms;
}

export function reminderMessage(item, kind) {
  const due = item.due.slice(0, 10);
  if (kind === "overdue") {
    return `Overdue since ${due}: "${item.title}" (owner: ${item.owner.name}). Decision: ${item.decision}`;
  }
  return `Due ${due}: "${item.title}" (owner: ${item.owner.name}). Decision: ${item.decision}`;
}

/**
 * Which open items need a nudge right now.
 * Returns one entry per item: kind is "overdue" or "due_soon"
 * (due within `withinHours` from `now`). Done, cancelled, and carried
 * items never produce reminders.
 */
export function dueReminders(items, { now = new Date(), withinHours = 24 } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (!(withinHours >= 0)) throw new TypeError("withinHours must be a number >= 0");
  const nowMs = toMs(now, "now");

  const reminders = [];
  for (const item of items) {
    if (item.status !== "open") continue;
    const dueMs = toMs(item.due, "item.due");
    let kind = null;
    if (dueMs < nowMs) kind = "overdue";
    else if (dueMs - nowMs <= withinHours * HOUR_MS) kind = "due_soon";
    if (kind === null) continue;
    reminders.push({
      actionItemId: item.id,
      owner: item.owner,
      kind,
      due: item.due,
      hoursUntilDue: Number(((dueMs - nowMs) / HOUR_MS).toFixed(2)),
      message: reminderMessage(item, kind),
    });
  }
  return reminders.sort((a, b) => a.due.localeCompare(b.due));
}

/**
 * Plan future reminder sends for one item at fixed offsets before its
 * due date, e.g. [48, 24, 2] hours. Sends already in the past relative
 * to `now` are dropped unless includePast is true. This only plans;
 * the host plugin owns the actual scheduling and sending.
 */
export function planReminders(
  item,
  { offsetsHours = [48, 24, 2], now = new Date(), channel = "slack", includePast = false } = {},
) {
  if (!item || item.status !== "open") return [];
  if (!Array.isArray(offsetsHours) || offsetsHours.some((h) => !(h >= 0))) {
    throw new TypeError("offsetsHours must be an array of numbers >= 0");
  }
  const dueMs = toMs(item.due, "item.due");
  const nowMs = toMs(now, "now");

  return [...new Set(offsetsHours)]
    .sort((a, b) => b - a)
    .map((offsetHours) => ({
      actionItemId: item.id,
      owner: item.owner,
      channel,
      offsetHours,
      sendAt: new Date(dueMs - offsetHours * HOUR_MS).toISOString(),
      message: reminderMessage(item, offsetHours === 0 ? "overdue" : "due_soon"),
    }))
    .filter((reminder) => includePast || toMs(reminder.sendAt, "sendAt") > nowMs);
}
