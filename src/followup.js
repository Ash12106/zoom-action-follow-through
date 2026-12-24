import { resolveDue, relativeMinutes } from "./live.js";
import { importTasks } from "./workflow.js";

const DAY = 86400000;
const clone = (value) => structuredClone(value);

function validDate(value, field) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) throw new TypeError(`${field} must be a valid date/time`);
  return date;
}

function parseTime(text, date) {
  const match = String(text).match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
    || String(text).match(/\bat\s+(\d{1,2}):(\d{2})\b/i);
  if (!match) return date;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const meridiem = match[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return date;
  const result = new Date(date);
  result.setUTCHours(hour, minute, 0, 0);
  return result;
}

export function detectFollowUpIntent(text, { now = new Date() } = {}) {
  const clean = String(text || "").trim();
  if (!/\b(follow[ -]?up|meet again|next meeting|reconvene|schedule (?:a |the )?(?:call|meeting)|check[ -]?in (?:call|meeting)?)\b/i.test(clean)) return null;
  const base = validDate(now, "now");
  let startsAt = null;
  let explicitDate = true;

  const isoDateTime = clean.match(/\b20\d\d-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:?\d\d)?)?\b/);
  const inDays = clean.match(/\bin\s+(\d+)\s+days?\b/i);
  const inWeeks = clean.match(/\bin\s+(\d+)\s+weeks?\b/i);
  const nextWeek = /\bnext week\b/i.test(clean);
  const tomorrow = /\btomorrow\b/i.test(clean);
  const weekday = clean.match(/\b(?:next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);

  const relMin = relativeMinutes(clean);
  const relativeNext = relMin !== null && /\bnext meeting\b/i.test(clean)
    && /(?:before (?:our |the )?next meeting|next meeting in|in [^.]*\bnext meeting\b)/i.test(clean);
  if (relativeNext) startsAt = new Date(base.getTime() + relMin * 60000);
  else if (isoDateTime) startsAt = validDate(isoDateTime[0].replace(" ", "T"), "follow-up date");
  else if (inDays) startsAt = new Date(base.getTime() + Number(inDays[1]) * DAY);
  else if (inWeeks) startsAt = new Date(base.getTime() + Number(inWeeks[1]) * 7 * DAY);
  else if (tomorrow) startsAt = new Date(base.getTime() + DAY);
  else if (weekday) {
    const due = resolveDue(`by ${weekday[1]}`, base);
    startsAt = new Date(`${due}T${base.toISOString().slice(11, 19)}Z`);
    if (/\bnext\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(clean)
      && startsAt.getTime() - base.getTime() < 7 * DAY
      && base.getUTCDay() !== startsAt.getUTCDay()) {
      // resolveDue already returns the coming weekday; "next" is kept as that
      // coming occurrence unless a reviewer edits it.
    }
  } else if (nextWeek) startsAt = new Date(base.getTime() + 7 * DAY);
  else {
    startsAt = new Date(base.getTime() + 7 * DAY);
    explicitDate = false;
  }

  startsAt = parseTime(clean, startsAt);
  const durationText = relativeNext ? clean.replace(/\b(?:\d+|thirty|twenty|fifteen|forty-?five|sixty|half an hour)\s*(?:minutes?|mins?|hours?)?\s+before (?:our |the )?next meeting\b/i, "") : clean;
  const duration = durationText.match(/\bfor\s+(\d+)\s*(?:min|mins|minutes)\b/i) || durationText.match(/\b(\d+)\s*(?:min|mins|minutes)\s+(?:meeting|call)\b/i);
  return {
    sourceText: clean,
    startsAt: startsAt.toISOString(),
    durationMinutes: duration ? Number(duration[1]) : 30,
    explicitDate,
    confidence: explicitDate ? 0.85 : 0.55,
  };
}

function normalizeTasks(tasks = []) {
  return tasks.map((task) => ({
    title: String(task.title || task.decision || "").trim(),
    decision: task.decision || task.title || null,
    owner: typeof task.owner === "string" ? task.owner : task.owner?.name || null,
    owners: Array.isArray(task.owners) ? task.owners : (task.owner ? [typeof task.owner === "string" ? task.owner : task.owner.name].filter(Boolean) : []),
    due: task.due ? String(task.due).slice(0, 10) : null,
    priority: task.priority || "normal",
    tags: task.tags || [],
    status: task.status || "open",
  })).filter((task) => task.title);
}

export function proposeFollowUp({
  meeting = {},
  transcript = [],
  tasks = [],
  participants = [],
  now = new Date(),
  defaultDurationMinutes = 30,
  timezone = "UTC",
} = {}) {
  const base = validDate(now, "now");
  const segments = Array.isArray(transcript) ? transcript : String(transcript).split(/\n+/).map((text) => ({ text }));
  let intent = null;
  for (const segment of segments) {
    intent = detectFollowUpIntent(segment.text, { now: base }) || intent;
  }

  const normalizedTasks = normalizeTasks(tasks);
  let startsAt;
  let reason;
  if (intent) {
    startsAt = new Date(intent.startsAt);
    reason = intent.explicitDate ? "Explicit follow-up date detected in meeting" : "Follow-up mentioned without a date; proposed 7 days later for reviewer confirmation";
  } else {
    const latestDue = normalizedTasks.map((task) => task.due).filter(Boolean).sort().at(-1);
    startsAt = latestDue
      ? new Date(new Date(`${latestDue}T${base.toISOString().slice(11, 19)}Z`).getTime() + DAY)
      : new Date(base.getTime() + 7 * DAY);
    reason = latestDue
      ? "No follow-up date stated; proposed one day after the latest task due date"
      : "No follow-up date or task due date stated; proposed 7 days later";
  }
  if (startsAt <= base) startsAt = new Date(base.getTime() + 7 * DAY);

  const durationMinutes = intent?.durationMinutes || defaultDurationMinutes;
  const attendees = [...new Set([
    ...participants,
    ...normalizedTasks.flatMap((task) => task.owners?.length ? task.owners : [task.owner]).filter(Boolean),
  ].map((person) => typeof person === "string" ? person : person.name || person.email).filter(Boolean))];
  const agenda = normalizedTasks.length
    ? normalizedTasks.map((task) => `Review: ${task.title}${task.owner ? ` (${task.owner})` : ""}${task.due ? `, due ${task.due}` : ""}`)
    : ["Review decisions and open action items from the previous meeting"];

  return {
    id: `followup_${Math.abs([...String(meeting.id || meeting.title || startsAt.toISOString())].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 0))}`,
    status: "pending_review",
    sourceMeetingId: meeting.id || null,
    title: meeting.title ? `Follow-up: ${meeting.title}` : "Follow-up meeting",
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + durationMinutes * 60000).toISOString(),
    durationMinutes,
    timezone,
    attendees,
    agenda,
    tasks: normalizedTasks,
    reason,
    sourceText: intent?.sourceText || null,
    confidence: intent?.confidence || 0.5,
    reviewer: null,
    reviewNote: null,
    audit: [{ action: "proposed", at: base.toISOString(), by: "system", note: reason }],
    committed: null,
  };
}

export function proposeFollowUpFromLive(live, options = {}) {
  if (!live || !Array.isArray(live.transcript)) throw new TypeError("live analyzer with transcript is required");
  return proposeFollowUp({
    meeting: { id: live.meetingId, title: options.title },
    transcript: live.transcript,
    tasks: options.tasks || live.candidates.filter((c) => c.type === "action"),
    participants: options.participants || [...new Set(live.transcript.map((segment) => segment.speaker).filter(Boolean))],
    now: options.now,
    defaultDurationMinutes: options.defaultDurationMinutes,
    timezone: options.timezone,
  });
}

function assertReviewable(proposal) {
  if (!proposal || proposal.status === "committed") throw new TypeError("proposal is already committed");
  if (!["pending_review", "changes_requested", "approved"].includes(proposal.status)) {
    throw new TypeError(`proposal cannot be reviewed from status ${proposal.status}`);
  }
}

export function editFollowUpProposal(proposal, patch = {}, { reviewer, at = new Date(), note = null } = {}) {
  assertReviewable(proposal);
  if (!reviewer) throw new TypeError("reviewer is required");
  const next = clone(proposal);
  for (const field of ["title", "timezone", "attendees", "agenda", "tasks"]) {
    if (patch[field] !== undefined) next[field] = clone(patch[field]);
  }
  if (patch.startsAt !== undefined) next.startsAt = validDate(patch.startsAt, "startsAt").toISOString();
  if (patch.durationMinutes !== undefined) {
    if (!Number.isFinite(patch.durationMinutes) || patch.durationMinutes < 5 || patch.durationMinutes > 480) {
      throw new TypeError("durationMinutes must be between 5 and 480");
    }
    next.durationMinutes = Number(patch.durationMinutes);
  }
  next.endsAt = new Date(new Date(next.startsAt).getTime() + next.durationMinutes * 60000).toISOString();
  next.tasks = normalizeTasks(next.tasks);
  next.status = "pending_review";
  next.reviewer = reviewer;
  next.reviewNote = note;
  next.audit.push({ action: "edited", at: validDate(at, "at").toISOString(), by: reviewer, note });
  return next;
}

export function reviewFollowUpProposal(proposal, { decision, reviewer, note = null, at = new Date() } = {}) {
  assertReviewable(proposal);
  if (!reviewer) throw new TypeError("reviewer is required");
  if (!["approve", "reject", "request_changes"].includes(decision)) {
    throw new TypeError("decision must be approve, reject, or request_changes");
  }
  const next = clone(proposal);
  if (decision === "approve") {
    if (!next.title?.trim()) throw new TypeError("title is required before approval");
    if (!next.attendees?.length) throw new TypeError("at least one attendee is required before approval");
    if (validDate(next.startsAt, "startsAt") <= validDate(at, "at")) throw new TypeError("follow-up must start in the future");
    const incomplete = next.tasks.filter((task) => !task.owner || !task.due);
    if (incomplete.length) throw new TypeError("every task needs an owner and due date before approval");
  }
  next.status = { approve: "approved", reject: "rejected", request_changes: "changes_requested" }[decision];
  next.reviewer = reviewer;
  next.reviewNote = note;
  next.audit.push({ action: next.status, at: validDate(at, "at").toISOString(), by: reviewer, note });
  return next;
}

export function toZoomMeetingPayload(proposal) {
  return {
    topic: proposal.title,
    type: 2,
    start_time: proposal.startsAt,
    duration: proposal.durationMinutes,
    timezone: proposal.timezone,
    agenda: proposal.agenda.join("\n"),
    settings: { join_before_host: false, waiting_room: true },
  };
}

export function toFollowUpJiraPayload(proposal, { projectKey, issueType = "Task", zoomJoinUrl = null } = {}) {
  if (!projectKey) throw new TypeError("projectKey is required");
  const lines = [
    `Follow-up meeting: ${proposal.startsAt} to ${proposal.endsAt} (${proposal.timezone})`,
    `Attendees: ${proposal.attendees.join(", ")}`,
    "",
    "Agenda:",
    ...proposal.agenda.map((item) => `- ${item}`),
    "",
    "Tasks:",
    ...proposal.tasks.map((task) => `- ${task.title} | owner: ${task.owner} | due: ${task.due}`),
  ];
  if (zoomJoinUrl) lines.push("", `Zoom: ${zoomJoinUrl}`);
  if (proposal.sourceMeetingId) lines.push("", `Source Zoom meeting: ${proposal.sourceMeetingId}`);
  return {
    fields: {
      project: { key: projectKey },
      summary: proposal.title,
      issuetype: { name: issueType },
      duedate: proposal.startsAt.slice(0, 10),
      labels: ["zoom-follow-up-meeting"],
      description: {
        type: "doc",
        version: 1,
        content: lines.map((line) => ({
          type: "paragraph",
          content: line ? [{ type: "text", text: line }] : [],
        })),
      },
    },
  };
}

function icsDate(value) {
  return new Date(value).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function toICS(proposal, { zoomJoinUrl = null } = {}) {
  const escape = (value) => String(value).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//zoom-action-follow-through//EN",
    "BEGIN:VEVENT",
    `UID:${proposal.id}@zoom-action-follow-through`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(proposal.startsAt)}`,
    `DTEND:${icsDate(proposal.endsAt)}`,
    `SUMMARY:${escape(proposal.title)}`,
    `DESCRIPTION:${escape([...proposal.agenda, zoomJoinUrl ? `Zoom: ${zoomJoinUrl}` : ""].filter(Boolean).join("\n"))}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

async function postJson(fetchImpl, url, headers, body) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${response.status} ${await response.text?.() || ""}`.trim());
  return response.json ? response.json() : null;
}

export async function commitApprovedFollowUp(proposal, {
  target = "jira",
  config = {},
  fetchImpl = globalThis.fetch,
  createZoomMeeting = null,
  at = new Date(),
} = {}) {
  if (!proposal || proposal.status !== "approved") {
    throw new TypeError("only an approved follow-up proposal can be committed");
  }
  let zoom = null;
  if (createZoomMeeting) zoom = await createZoomMeeting(toZoomMeetingPayload(proposal), clone(proposal));
  else if (config.createZoomMeeting) {
    if (!config.zoomAccessToken) throw new TypeError("company Zoom access token is required to create the meeting");
    zoom = await postJson(
      fetchImpl,
      `${(config.zoomBaseUrl || "https://api.zoom.us/v2").replace(/\/$/, "")}/users/me/meetings`,
      { authorization: `Bearer ${config.zoomAccessToken}` },
      toZoomMeetingPayload(proposal),
    );
  }
  const zoomJoinUrl = zoom?.join_url || zoom?.joinUrl || null;
  let meetingResult;
  let taskResult;

  if (target === "jira") {
    if (!config.baseUrl || !config.email || !config.apiToken || !config.projectKey) {
      throw new TypeError("Jira baseUrl/email/apiToken/projectKey required from company");
    }
    const auth = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
    meetingResult = await postJson(
      fetchImpl,
      `${config.baseUrl.replace(/\/$/, "")}/rest/api/3/issue`,
      { authorization: `Basic ${auth}` },
      toFollowUpJiraPayload(proposal, { ...config, zoomJoinUrl }),
    );
    taskResult = await importTasks(proposal.tasks, { target: "jira", config, fetchImpl });
  } else if (target === "webhook") {
    if (!config.url) throw new TypeError("workflow webhook url required");
    meetingResult = await postJson(fetchImpl, config.url, config.headers || {}, {
      event: "meeting.follow_up.approved",
      meeting: {
        id: proposal.id,
        title: proposal.title,
        startsAt: proposal.startsAt,
        endsAt: proposal.endsAt,
        timezone: proposal.timezone,
        attendees: proposal.attendees,
        agenda: proposal.agenda,
        sourceMeetingId: proposal.sourceMeetingId,
        zoomJoinUrl,
      },
      tasks: proposal.tasks,
      reviewer: proposal.reviewer,
    });
    taskResult = { total: proposal.tasks.length, imported: proposal.tasks.length, failed: 0, results: [] };
  } else if (["asana", "trello", "slack"].includes(target)) {
    taskResult = await importTasks([
      {
        title: proposal.title,
        decision: proposal.agenda.join("; "),
        owner: proposal.attendees[0],
        due: proposal.startsAt.slice(0, 10),
        tags: ["zoom-follow-up-meeting"],
      },
      ...proposal.tasks,
    ], { target, config, fetchImpl });
    meetingResult = taskResult.results[0]?.result || null;
  } else {
    throw new TypeError(`unknown target ${target}`);
  }

  const next = clone(proposal);
  next.status = "committed";
  next.committed = {
    target,
    at: validDate(at, "at").toISOString(),
    meeting: meetingResult,
    tasks: taskResult,
    zoomJoinUrl,
  };
  next.audit.push({ action: "committed", at: next.committed.at, by: proposal.reviewer, note: target });
  return next;
}
