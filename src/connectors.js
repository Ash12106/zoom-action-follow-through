import { commitApprovedFollowUp, toFollowUpJiraPayload, toICS, toZoomMeetingPayload } from "./followup.js";
import { importTasks } from "./workflow.js";
import { PhantomConnector, phantomConfigFromEnv } from "./phantom.js";
export { PhantomConnector } from "./phantom.js";

const SECRET_FIELDS = /(api[_-]?key|token|secret|password|authorization)/i;

export function assertNoSecrets(value, path = "arguments") {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELDS.test(key)) {
      throw new TypeError(`${path}.${key} must not be passed as a tool argument; configure credentials in the server environment`);
    }
    assertNoSecrets(child, `${path}.${key}`);
  }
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

export class JiraConnector {
  constructor(config = {}, fetchImpl = globalThis.fetch) {
    this.id = "jira";
    this.config = config;
    this.fetchImpl = fetchImpl;
  }
  describe() {
    return {
      id: this.id,
      name: "Jira",
      configured: Boolean(this.config.baseUrl && this.config.email && this.config.apiToken && this.config.projectKey),
      operations: ["create_task", "create_follow_up_meeting", "commit_approved_follow_up"],
      credentialSource: "server environment (BYOK)",
    };
  }
  assertConfigured() {
    if (!this.describe().configured) throw new TypeError("Jira connector is not configured in the server environment");
  }
  async createTasks(tasks) {
    this.assertConfigured();
    return importTasks(tasks, { target: "jira", config: this.config, fetchImpl: this.fetchImpl });
  }
  async createFollowUpMeeting(proposal, { zoomJoinUrl = null } = {}) {
    this.assertConfigured();
    const auth = Buffer.from(`${this.config.email}:${this.config.apiToken}`).toString("base64");
    return postJson(
      this.fetchImpl,
      `${this.config.baseUrl.replace(/\/$/, "")}/rest/api/3/issue`,
      { authorization: `Basic ${auth}` },
      toFollowUpJiraPayload(proposal, { ...this.config, zoomJoinUrl }),
    );
  }
  async commitApprovedFollowUp(proposal) {
    this.assertConfigured();
    return commitApprovedFollowUp(proposal, { target: "jira", config: this.config, fetchImpl: this.fetchImpl });
  }
}

export class WorkflowConnector {
  constructor(config = {}, fetchImpl = globalThis.fetch) {
    this.id = "workflow";
    this.config = config;
    this.fetchImpl = fetchImpl;
  }
  describe() {
    return {
      id: this.id,
      name: "Company workflow webhook",
      configured: Boolean(this.config.url),
      operations: ["send_event", "create_tasks", "commit_approved_follow_up"],
      credentialSource: "server environment (BYOK)",
    };
  }
  assertConfigured() {
    if (!this.config.url) throw new TypeError("Workflow webhook connector is not configured in the server environment");
  }
  async sendEvent(event, payload = {}) {
    this.assertConfigured();
    assertNoSecrets(payload);
    return postJson(this.fetchImpl, this.config.url, this.config.headers || {}, { event, ...payload });
  }
  async createTasks(tasks) {
    this.assertConfigured();
    return importTasks(tasks, { target: "webhook", config: this.config, fetchImpl: this.fetchImpl });
  }
  async commitApprovedFollowUp(proposal) {
    this.assertConfigured();
    return commitApprovedFollowUp(proposal, { target: "webhook", config: this.config, fetchImpl: this.fetchImpl });
  }
}

export class CalendarConnector {
  constructor(config = {}, fetchImpl = globalThis.fetch) {
    this.id = "calendar";
    this.config = config;
    this.fetchImpl = fetchImpl;
  }
  describe() {
    return {
      id: this.id,
      name: "Calendar",
      configured: true,
      mode: this.config.webhookUrl ? "ics+webhook" : "ics",
      operations: ["create_event_ics", "google_calendar_url", "outlook_calendar_url", "send_event_webhook"],
      credentialSource: this.config.webhookUrl ? "server environment (BYOK)" : "none for ICS/links",
    };
  }
  createEvent(proposal, { zoomJoinUrl = null } = {}) {
    if (!proposal?.startsAt || !proposal?.endsAt || !proposal?.title) {
      throw new TypeError("calendar event needs title, startsAt, and endsAt");
    }
    const compact = (value) => new Date(value).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const details = [...(proposal.agenda || []), zoomJoinUrl ? `Zoom: ${zoomJoinUrl}` : ""].filter(Boolean).join("\n");
    const google = new URL("https://calendar.google.com/calendar/render");
    google.searchParams.set("action", "TEMPLATE");
    google.searchParams.set("text", proposal.title);
    google.searchParams.set("dates", `${compact(proposal.startsAt)}/${compact(proposal.endsAt)}`);
    google.searchParams.set("details", details);
    if (proposal.attendees?.length) google.searchParams.set("add", proposal.attendees.join(","));

    const outlook = new URL("https://outlook.office.com/calendar/0/deeplink/compose");
    outlook.searchParams.set("path", "/calendar/action/compose");
    outlook.searchParams.set("rru", "addevent");
    outlook.searchParams.set("subject", proposal.title);
    outlook.searchParams.set("startdt", proposal.startsAt);
    outlook.searchParams.set("enddt", proposal.endsAt);
    outlook.searchParams.set("body", details);

    return {
      title: proposal.title,
      startsAt: proposal.startsAt,
      endsAt: proposal.endsAt,
      timezone: proposal.timezone || "UTC",
      attendees: proposal.attendees || [],
      ics: toICS(proposal, { zoomJoinUrl }),
      googleCalendarUrl: google.toString(),
      outlookCalendarUrl: outlook.toString(),
    };
  }
  async sendEvent(proposal, options = {}) {
    const event = this.createEvent(proposal, options);
    if (!this.config.webhookUrl) return { delivered: false, reason: "No calendar webhook configured; use ICS or calendar link", event };
    const result = await postJson(this.fetchImpl, this.config.webhookUrl, this.config.headers || {}, {
      event: "calendar.event.create",
      calendarEvent: event,
    });
    return { delivered: true, result, event };
  }
}

export class ZoomConnector {
  constructor(config = {}, fetchImpl = globalThis.fetch) {
    this.id = "zoom";
    this.config = config;
    this.fetchImpl = fetchImpl;
  }
  describe() {
    return {
      id: this.id,
      name: "Zoom",
      configured: Boolean(this.config.accessToken),
      operations: ["meeting_payload", "create_meeting"],
      credentialSource: "server environment (BYOK)",
    };
  }
  async createMeeting(proposal) {
    if (!this.config.accessToken) throw new TypeError("Zoom connector is not configured in the server environment");
    return postJson(
      this.fetchImpl,
      `${(this.config.baseUrl || "https://api.zoom.us/v2").replace(/\/$/, "")}/users/me/meetings`,
      { authorization: `Bearer ${this.config.accessToken}` },
      toZoomMeetingPayload(proposal),
    );
  }
}

export class ConnectorRegistry {
  constructor(connectors = []) {
    this.connectors = new Map();
    for (const connector of connectors) this.register(connector);
  }
  register(connector) {
    if (!connector?.id) throw new TypeError("connector id is required");
    this.connectors.set(connector.id, connector);
    return connector;
  }
  get(id) {
    const connector = this.connectors.get(id);
    if (!connector) throw new TypeError(`unknown connector ${id}`);
    return connector;
  }
  list() {
    return [...this.connectors.values()].map((connector) => connector.describe());
  }
}

export function connectorsFromEnv(env = process.env, fetchImpl = globalThis.fetch) {
  return new ConnectorRegistry([
    new JiraConnector({
      baseUrl: env.JIRA_BASE_URL,
      email: env.JIRA_EMAIL,
      apiToken: env.JIRA_API_TOKEN,
      projectKey: env.JIRA_PROJECT_KEY,
    }, fetchImpl),
    new CalendarConnector({
      webhookUrl: env.CALENDAR_WEBHOOK_URL,
      headers: env.CALENDAR_WEBHOOK_AUTH ? { authorization: env.CALENDAR_WEBHOOK_AUTH } : {},
    }, fetchImpl),
    new WorkflowConnector({
      url: env.WORKFLOW_WEBHOOK_URL,
      headers: env.WORKFLOW_WEBHOOK_AUTH ? { authorization: env.WORKFLOW_WEBHOOK_AUTH } : {},
    }, fetchImpl),
    new PhantomConnector(phantomConfigFromEnv(env), fetchImpl),
    new ZoomConnector({
      accessToken: env.ZOOM_ACCESS_TOKEN,
      baseUrl: env.ZOOM_BASE_URL,
    }, fetchImpl),
  ]);
}
