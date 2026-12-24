const STATUSES = new Set(["open", "done", "cancelled", "carried"]);
const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);

function requireText(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} is required and must be a non-empty string`);
  }
  return value.trim();
}

function optionalText(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function toIsoDate(value, field) {
  if (value === undefined || value === null || value === "") {
    throw new TypeError(`${field} is required`);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`${field} must be a valid date, got: ${value}`);
  }
  return date.toISOString();
}

function normalizeOwner(owner) {
  if (typeof owner === "string") {
    return { name: requireText(owner, "owner"), email: null };
  }
  if (owner && typeof owner === "object") {
    return {
      name: requireText(owner.name, "owner.name"),
      email: optionalText(owner.email),
    };
  }
  throw new TypeError("owner is required (a name string or { name, email })");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * In-memory store for meetings and their action items.
 *
 * The store is deliberately transport-free: no Zoom API calls, no network,
 * no API keys. A host plugin feeds it meetings and captured items, then
 * uses the reminder planner and the export payload builders. Persist with
 * toJSON() / FollowThroughStore.fromJSON().
 */
export class FollowThroughStore {
  #meetings = new Map();
  #items = new Map();
  #sequence = 0;

  addMeeting({ id, title, seriesId = null, startsAt = null } = {}) {
    const meetingId = requireText(id, "meeting id");
    if (this.#meetings.has(meetingId)) {
      throw new Error(`meeting already exists: ${meetingId}`);
    }
    const meeting = {
      id: meetingId,
      title: requireText(title, "meeting title"),
      seriesId: optionalText(seriesId),
      startsAt: startsAt === null ? null : toIsoDate(startsAt, "startsAt"),
    };
    this.#meetings.set(meetingId, meeting);
    return clone(meeting);
  }

  getMeeting(id) {
    const meeting = this.#meetings.get(id);
    return meeting ? clone(meeting) : null;
  }

  listMeetings() {
    return [...this.#meetings.values()].map(clone);
  }

  /**
   * Capture one action item from a meeting decision.
   * decision, owner, and due are all required: an item without any of
   * the three is exactly the kind that gets lost between meetings.
   */
  captureActionItem({
    meetingId,
    decision,
    title = null,
    owner,
    due,
    description = null,
    priority = "normal",
    tags = [],
    createdAt = new Date(),
  } = {}) {
    const meeting = this.#meetings.get(meetingId);
    if (!meeting) {
      throw new Error(`unknown meeting: ${meetingId}. Call addMeeting first.`);
    }
    if (!PRIORITIES.has(priority)) {
      throw new TypeError(
        `priority must be one of ${[...PRIORITIES].join(", ")}, got: ${priority}`,
      );
    }
    if (!Array.isArray(tags)) {
      throw new TypeError("tags must be an array of strings");
    }

    const cleanDecision = requireText(decision, "decision");
    const item = {
      id: `ai_${++this.#sequence}`,
      meetingId: meeting.id,
      seriesId: meeting.seriesId,
      decision: cleanDecision,
      title: optionalText(title) ?? cleanDecision,
      description: optionalText(description),
      owner: normalizeOwner(owner),
      due: toIsoDate(due, "due"),
      priority,
      tags: tags.map((tag) => requireText(tag, "tag")),
      status: "open",
      createdAt: toIsoDate(createdAt, "createdAt"),
      completedAt: null,
      carriedFromId: null,
      carryCount: 0,
      history: [
        { type: "captured", at: toIsoDate(createdAt, "createdAt"), meetingId: meeting.id },
      ],
    };
    this.#items.set(item.id, item);
    return clone(item);
  }

  getActionItem(id) {
    const item = this.#items.get(id);
    return item ? clone(item) : null;
  }

  listActionItems({ status = null, meetingId = null, seriesId = null, ownerName = null } = {}) {
    if (status !== null && !STATUSES.has(status)) {
      throw new TypeError(`status must be one of ${[...STATUSES].join(", ")}`);
    }
    return [...this.#items.values()]
      .filter((item) => status === null || item.status === status)
      .filter((item) => meetingId === null || item.meetingId === meetingId)
      .filter((item) => seriesId === null || item.seriesId === seriesId)
      .filter(
        (item) =>
          ownerName === null ||
          item.owner.name.toLowerCase() === String(ownerName).toLowerCase(),
      )
      .map(clone);
  }

  completeActionItem(id, { completedAt = new Date(), note = null } = {}) {
    const item = this.#mustGetOpen(id, "complete");
    item.status = "done";
    item.completedAt = toIsoDate(completedAt, "completedAt");
    item.history.push({ type: "completed", at: item.completedAt, note: optionalText(note) });
    return clone(item);
  }

  cancelActionItem(id, { at = new Date(), reason = null } = {}) {
    const item = this.#mustGetOpen(id, "cancel");
    item.status = "cancelled";
    item.history.push({
      type: "cancelled",
      at: toIsoDate(at, "at"),
      reason: optionalText(reason),
    });
    return clone(item);
  }

  reopenActionItem(id, { at = new Date() } = {}) {
    const item = this.#items.get(id);
    if (!item) throw new Error(`unknown action item: ${id}`);
    if (item.status === "carried") {
      throw new Error(
        `action item ${id} was carried to a later meeting; reopen the carried copy instead`,
      );
    }
    item.status = "open";
    item.completedAt = null;
    item.history.push({ type: "reopened", at: toIsoDate(at, "at") });
    return clone(item);
  }

  /**
   * Carry every unfinished (open) item from one meeting into the next.
   *
   * Move semantics, not copy: the original is marked "carried" so it is
   * never counted twice, and a fresh open item is created in the target
   * meeting with carriedFromId pointing back and carryCount incremented.
   * Done and cancelled items stay behind. Calling this twice is safe:
   * the second call finds no open items left in the source meeting.
   * Due dates are preserved, so an item that was already late stays
   * visibly overdue instead of getting a silent extension.
   */
  carryUnfinishedToNextMeeting({ fromMeetingId, toMeetingId, at = new Date() } = {}) {
    const from = this.#meetings.get(fromMeetingId);
    const to = this.#meetings.get(toMeetingId);
    if (!from) throw new Error(`unknown meeting: ${fromMeetingId}`);
    if (!to) throw new Error(`unknown meeting: ${toMeetingId}`);
    if (fromMeetingId === toMeetingId) {
      throw new Error("fromMeetingId and toMeetingId must differ");
    }
    const carriedAt = toIsoDate(at, "at");

    const carried = [];
    const skipped = [];
    for (const item of [...this.#items.values()]) {
      if (item.meetingId !== fromMeetingId) continue;
      if (item.status !== "open") {
        skipped.push({ id: item.id, status: item.status });
        continue;
      }
      item.status = "carried";
      item.history.push({ type: "carried_out", at: carriedAt, toMeetingId });

      const next = {
        ...clone(item),
        id: `ai_${++this.#sequence}`,
        meetingId: toMeetingId,
        seriesId: to.seriesId ?? item.seriesId,
        status: "open",
        completedAt: null,
        carriedFromId: item.id,
        carryCount: item.carryCount + 1,
        history: [
          ...clone(item.history),
          { type: "carried_in", at: carriedAt, fromMeetingId },
        ],
      };
      this.#items.set(next.id, next);
      carried.push(clone(next));
    }
    return { carried, skipped };
  }

  /** Open items due before `now`, oldest due date first. */
  overdueItems({ now = new Date(), seriesId = null } = {}) {
    const nowMs = new Date(toIsoDate(now, "now")).getTime();
    return this.listActionItems({ status: "open", seriesId })
      .filter((item) => new Date(item.due).getTime() < nowMs)
      .sort((a, b) => a.due.localeCompare(b.due));
  }

  getSummary({ now = new Date(), seriesId = null } = {}) {
    const items = this.listActionItems({ seriesId });
    const counts = { open: 0, done: 0, cancelled: 0, carried: 0 };
    for (const item of items) counts[item.status] += 1;
    const decided = counts.done + counts.open;
    return {
      total: items.length,
      ...counts,
      overdue: this.overdueItems({ now, seriesId }).length,
      // Share of live work (done vs still open) that actually finished.
      // Carried originals are excluded so a carry never inflates the rate.
      completionRate: decided === 0 ? null : Number((counts.done / decided).toFixed(3)),
    };
  }

  toJSON() {
    return {
      version: 1,
      sequence: this.#sequence,
      meetings: [...this.#meetings.values()].map(clone),
      items: [...this.#items.values()].map(clone),
    };
  }

  static fromJSON(snapshot) {
    if (!snapshot || snapshot.version !== 1) {
      throw new TypeError("unsupported snapshot: expected { version: 1, meetings, items }");
    }
    const store = new FollowThroughStore();
    store.#sequence = snapshot.sequence ?? 0;
    for (const meeting of snapshot.meetings ?? []) {
      store.#meetings.set(meeting.id, clone(meeting));
    }
    for (const item of snapshot.items ?? []) {
      store.#items.set(item.id, clone(item));
    }
    return store;
  }

  #mustGetOpen(id, verb) {
    const item = this.#items.get(id);
    if (!item) throw new Error(`unknown action item: ${id}`);
    if (item.status !== "open") {
      throw new Error(`cannot ${verb} action item ${id}: status is ${item.status}`);
    }
    return item;
  }
}
