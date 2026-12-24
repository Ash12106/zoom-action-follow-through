import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  CalendarConnector,
  ConnectorRegistry,
  JiraConnector,
  McpServer,
  WorkflowConnector,
  connectorsFromEnv,
  proposeFollowUp,
  reviewFollowUpProposal,
} from "../src/index.js";

const now = new Date("2026-12-24T10:00:00Z");
function approvedProposal() {
  return reviewFollowUpProposal(
    proposeFollowUp({
      meeting: { id: "zoom_1", title: "Launch" },
      tasks: [{ title: "Ship pricing", owner: "Priya", due: "2026-12-30" }],
      participants: ["Ash"],
      now,
    }),
    { decision: "approve", reviewer: "Ash", at: now },
  );
}

test("connector registry describes configuration without credentials", () => {
  const registry = connectorsFromEnv({
    JIRA_BASE_URL: "https://co.atlassian.net",
    JIRA_EMAIL: "a@co.com",
    JIRA_API_TOKEN: "secret-token",
    JIRA_PROJECT_KEY: "OPS",
    WORKFLOW_WEBHOOK_URL: "https://co.example/hook",
  });
  const list = registry.list();
  assert.deepEqual(list.map((item) => item.id), ["jira", "calendar", "workflow", "zoom"]);
  assert.equal(list.find((item) => item.id === "jira").configured, true);
  assert.ok(!JSON.stringify(list).includes("secret-token"));
});

test("calendar connector creates ICS and Google/Outlook links", () => {
  const event = new CalendarConnector().createEvent(approvedProposal(), { zoomJoinUrl: "https://zoom.us/j/example" });
  assert.match(event.ics, /BEGIN:VEVENT/);
  assert.match(event.googleCalendarUrl, /calendar\.google\.com/);
  assert.match(event.outlookCalendarUrl, /outlook\.office\.com/);
  assert.match(decodeURIComponent(event.googleCalendarUrl), /zoom\.us/);
});

test("MCP initialize and tools/list expose connector tools", async () => {
  const server = new McpServer({ connectors: connectorsFromEnv({}) });
  const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.serverInfo.name, "zoom-action-follow-through");
  const listed = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("commit_follow_up"));
  assert.ok(names.includes("calendar_create_event"));
  assert.ok(names.includes("jira_create_tasks"));
  assert.ok(names.includes("workflow_send_event"));
});

test("MCP analyzes meeting and returns follow-up proposal", async () => {
  const server = new McpServer({ connectors: connectorsFromEnv({}) });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "analyze_live_meeting",
      arguments: {
        meetingId: "zoom_1",
        title: "Launch",
        segments: [
          { speaker: "Ash", text: "Priya will ship pricing by 2026-12-30" },
          { speaker: "Priya", text: "Let's schedule a follow-up meeting next week at 3pm" },
        ],
      },
    },
  });
  assert.equal(response.result.structuredContent.readyTasks.length, 1);
  assert.equal(response.result.structuredContent.followUpProposal.status, "pending_review");
});

test("MCP rejects credentials passed as tool arguments", async () => {
  const server = new McpServer({ connectors: connectorsFromEnv({}) });
  const response = await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "jira_create_tasks", arguments: { tasks: [], apiToken: "nope" } },
  });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /server environment/);
});

test("MCP commits approved follow-up to Jira and calendar", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ key: `OPS-${calls.length}` }) };
  };
  const registry = new ConnectorRegistry([
    new JiraConnector({ baseUrl: "https://co.atlassian.net", email: "a@co.com", apiToken: "tok", projectKey: "OPS" }, fetchImpl),
    new CalendarConnector(),
    new WorkflowConnector({}, fetchImpl),
  ]);
  const server = new McpServer({ connectors: registry });
  const result = await server.callTool("commit_follow_up", {
    proposal: approvedProposal(),
    target: "jira",
    createCalendarEvent: true,
  });
  assert.equal(result.committed.status, "committed");
  assert.equal(calls.length, 2);
  assert.match(result.calendar.event.ics, /Follow-up: Launch/);
});

test("MCP workflow tool sends approved event payload", async () => {
  let sent;
  const registry = new ConnectorRegistry([
    new WorkflowConnector({ url: "https://co.example/hook" }, async (url, options) => {
      sent = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true }) };
    }),
  ]);
  const server = new McpServer({ connectors: registry });
  await server.callTool("workflow_send_event", { event: "meeting.done", payload: { meetingId: "zoom_1" } });
  assert.deepEqual(sent, { event: "meeting.done", meetingId: "zoom_1" });
});

test("stdio MCP server answers initialize and tools/list", async () => {
  const child = spawn(process.execPath, ["bin/mcp-server.js"], {
    cwd: new URL("..", import.meta.url),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stdin.end([
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    "",
  ].join("\n"));
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const responses = output.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.ok(responses[1].result.tools.some((tool) => tool.name === "list_connectors"));
});
