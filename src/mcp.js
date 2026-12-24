import { assertNoSecrets, connectorsFromEnv } from "./connectors.js";
import {
  editFollowUpProposal,
  proposeFollowUp,
  reviewFollowUpProposal,
} from "./followup.js";
import { LiveMeetingAnalyzer } from "./live.js";
import { cleanTranscriptSegments } from "./quality.js";
import { ExternalAiConnector, aiConfigFromEnv } from "./ai.js";
import { classifyActionVsNarration, ML_MODEL_INFO } from "./ml.js";
import { PhantomConnector, phantomConfigFromEnv } from "./phantom.js";

const objectSchema = (properties = {}, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: true,
});

export const MCP_TOOLS = [
  {
    name: "list_connectors",
    description: "List Jira, calendar, workflow, and Zoom connectors and whether each is configured. Never returns credentials.",
    inputSchema: objectSchema(),
  },
  {
    name: "analyze_live_meeting",
    description: "Analyze live caption/transcript segments into ready tasks, needs-review items, and a follow-up meeting proposal.",
    inputSchema: objectSchema({
      meetingId: { type: "string" },
      title: { type: "string" },
      timezone: { type: "string" },
      segments: { type: "array", items: { type: "object" } },
      participants: { type: "array", items: { type: "string" } },
      corrections: { type: "object" },
    }, ["segments"]),
  },
  {
    name: "clean_transcript",
    description: "Score caption confidence, apply corrections dictionary, fuzzy-match names/dates, flag speaker diarization uncertainty and needs-review segments. Local only, no AI call.",
    inputSchema: objectSchema({
      segments: { type: "array", items: { type: "object" } },
      participants: { type: "array", items: { type: "string" } },
      corrections: { type: "object" },
    }, ["segments"]),
  },
  {
    name: "cleanup_transcript_ai",
    description: "Clean imperfect captions with the company BYOK AI from the MCP server environment (AI_BASE_URL/AI_MODEL/AI_API_KEY). Uncertain names, dates, and speakers are flagged needsReview, never invented.",
    inputSchema: objectSchema({
      segments: { type: "array", items: { type: "object" } },
      participants: { type: "array", items: { type: "string" } },
      corrections: { type: "object" },
    }, ["segments"]),
  },
  {
    name: "classify_action_narration",
    description: "Local ML (TF-IDF logistic regression, no API key) classifying meeting sentences as action commitment vs narration, with probability and top features. Uncertain band should go to reviewer or company BYOK AI.",
    inputSchema: objectSchema({
      texts: { type: "array", items: { type: "string" } },
    }, ["texts"]),
  },
  {
    name: "propose_follow_up",
    description: "Propose a follow-up meeting from transcript text and tasks. Proposal remains pending reviewer approval.",
    inputSchema: objectSchema({
      meeting: { type: "object" },
      transcript: { type: "array", items: { type: "object" } },
      tasks: { type: "array", items: { type: "object" } },
      participants: { type: "array", items: { type: "string" } },
      timezone: { type: "string" },
    }),
  },
  {
    name: "edit_follow_up",
    description: "Reviewer edits a pending follow-up proposal date, duration, attendees, agenda, or tasks.",
    inputSchema: objectSchema({
      proposal: { type: "object" },
      patch: { type: "object" },
      reviewer: { type: "string" },
      note: { type: "string" },
    }, ["proposal", "patch", "reviewer"]),
  },
  {
    name: "review_follow_up",
    description: "Reviewer approves, rejects, or requests changes to a follow-up proposal.",
    inputSchema: objectSchema({
      proposal: { type: "object" },
      decision: { type: "string", enum: ["approve", "reject", "request_changes"] },
      reviewer: { type: "string" },
      note: { type: "string" },
    }, ["proposal", "decision", "reviewer"]),
  },
  {
    name: "commit_follow_up",
    description: "Commit an approved follow-up meeting and its tasks to Jira or the company workflow. Optionally creates Zoom and calendar artifacts first.",
    inputSchema: objectSchema({
      proposal: { type: "object" },
      target: { type: "string", enum: ["jira", "workflow"] },
      createZoomMeeting: { type: "boolean" },
      createCalendarEvent: { type: "boolean" },
    }, ["proposal"]),
  },
  {
    name: "jira_create_tasks",
    description: "Create tasks in the configured company Jira project. Credentials come only from the MCP server environment.",
    inputSchema: objectSchema({
      tasks: { type: "array", items: { type: "object" } },
    }, ["tasks"]),
  },
  {
    name: "calendar_create_event",
    description: "Create ICS plus Google/Outlook calendar links for an approved proposal; sends to a configured calendar webhook when present.",
    inputSchema: objectSchema({
      proposal: { type: "object" },
      zoomJoinUrl: { type: "string" },
      sendWebhook: { type: "boolean" },
    }, ["proposal"]),
  },
  {
    name: "phantom_health",
    description: "Health of the optional Phantom speaker-extraction sidecar (disabled unless PHANTOM_ENABLED=true).",
    inputSchema: objectSchema(),
  },
  {
    name: "extract_speakers",
    description: "Post-meeting Phantom sidecar: separate overlapping speakers from a consented recording into speaker-attributed transcript segments. Unconfirmed identities stay needsReview. Requires consent:true.",
    inputSchema: objectSchema({
      recordingUrl: { type: "string" }, recordingPath: { type: "string" },
      meetingId: { type: "string" }, participants: { type: "array", items: { type: "string" } },
      consent: { type: "boolean" }, language: { type: "string" },
    }, ["consent"]),
  },
  {
    name: "workflow_send_event",
    description: "Send a non-secret event payload to the configured company workflow webhook.",
    inputSchema: objectSchema({
      event: { type: "string" },
      payload: { type: "object" },
    }, ["event"]),
  },
];

function textResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

export class McpServer {
  constructor({ connectors = connectorsFromEnv(), name = "zoom-action-follow-through", version = "1.0.0", ai = null, env = process.env, phantom = null } = {}) {
    this.phantom = phantom || new PhantomConnector(phantomConfigFromEnv(env));
    this.connectors = connectors;
    this.ai = ai;
    this.env = env;
    this.name = name;
    this.version = version;
  }

  async callTool(name, args = {}) {
    assertNoSecrets(args);
    switch (name) {
      case "list_connectors":
        return { connectors: this.connectors.list() };
      case "analyze_live_meeting": {
        const live = new LiveMeetingAnalyzer({ meetingId: args.meetingId || "live-meeting", participants: args.participants || [], corrections: args.corrections || {} });
        live.ingestMany(args.segments || []);
        const { proposeFollowUpFromLive } = await import("./followup.js");
        return {
          summary: live.summary(),
          transcript: live.transcript,
          readyTasks: live.readyTasks(),
          needsReview: live.needsReview(),
          followUpProposal: proposeFollowUpFromLive(live, {
            title: args.title,
            participants: args.participants,
            timezone: args.timezone,
          }),
        };
      }
      case "clean_transcript":
        return cleanTranscriptSegments(args.segments || [], {
          participants: args.participants || [],
          corrections: args.corrections || {},
        });
      case "cleanup_transcript_ai": {
        const ai = this.ai || new ExternalAiConnector(aiConfigFromEnv(this.env));
        const segments = await ai.cleanupTranscript(args.segments || [], {
          participants: args.participants || [],
          corrections: args.corrections || {},
        });
        return { segments, needsReview: segments.filter((s) => s.needsReview).length };
      }
      case "classify_action_narration":
        return { model: { version: ML_MODEL_INFO.version, kind: ML_MODEL_INFO.kind, threshold: ML_MODEL_INFO.threshold },
          results: (args.texts || []).map((text) => ({ text, ...classifyActionVsNarration(text) })) };
      case "propose_follow_up":
        return proposeFollowUp(args);
      case "edit_follow_up":
        return editFollowUpProposal(args.proposal, args.patch, { reviewer: args.reviewer, note: args.note });
      case "review_follow_up":
        return reviewFollowUpProposal(args.proposal, {
          decision: args.decision,
          reviewer: args.reviewer,
          note: args.note,
        });
      case "commit_follow_up": {
        if (args.proposal?.status !== "approved") throw new TypeError("only an approved follow-up proposal can be committed");
        let zoom = null;
        let proposal = args.proposal;
        if (args.createZoomMeeting) {
          zoom = await this.connectors.get("zoom").createMeeting(proposal);
        }
        const zoomJoinUrl = zoom?.join_url || zoom?.joinUrl || null;
        const connector = this.connectors.get(args.target || "jira");
        let committed;
        if ((args.target || "jira") === "jira" && zoomJoinUrl) {
          const meeting = await connector.createFollowUpMeeting(proposal, { zoomJoinUrl });
          const tasks = await connector.createTasks(proposal.tasks);
          committed = {
            ...proposal,
            status: "committed",
            committed: { target: "jira", at: new Date().toISOString(), meeting, tasks, zoomJoinUrl },
          };
        } else {
          committed = await connector.commitApprovedFollowUp(proposal);
          if (zoomJoinUrl) committed.committed.zoomJoinUrl = zoomJoinUrl;
        }
        const calendar = args.createCalendarEvent
          ? await this.connectors.get("calendar").sendEvent(committed, { zoomJoinUrl })
          : null;
        return { committed, zoom, calendar };
      }
      case "jira_create_tasks":
        return this.connectors.get("jira").createTasks(args.tasks || []);
      case "calendar_create_event":
        return args.sendWebhook
          ? this.connectors.get("calendar").sendEvent(args.proposal, { zoomJoinUrl: args.zoomJoinUrl })
          : this.connectors.get("calendar").createEvent(args.proposal, { zoomJoinUrl: args.zoomJoinUrl });
      case "phantom_health":
        return this.phantom.health();
      case "extract_speakers":
        return this.phantom.extractSpeakers(args);
      case "workflow_send_event":
        return this.connectors.get("workflow").sendEvent(args.event, args.payload || {});
      default:
        throw new TypeError(`unknown tool ${name}`);
    }
  }

  async handle(message) {
    if (!message || message.jsonrpc !== "2.0" || !message.method) {
      return this.error(message?.id ?? null, -32600, "Invalid Request");
    }
    if (message.method.startsWith("notifications/")) return null;
    try {
      let result;
      if (message.method === "initialize") {
        result = {
          protocolVersion: message.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.name, version: this.version },
        };
      } else if (message.method === "ping") {
        result = {};
      } else if (message.method === "tools/list") {
        result = { tools: MCP_TOOLS };
      } else if (message.method === "tools/call") {
        const value = await this.callTool(message.params?.name, message.params?.arguments || {});
        result = textResult(value);
      } else {
        return this.error(message.id, -32601, `Method not found: ${message.method}`);
      }
      return { jsonrpc: "2.0", id: message.id, result };
    } catch (error) {
      if (message.method === "tools/call") {
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: error.message }],
            isError: true,
          },
        };
      }
      return this.error(message.id, -32603, error.message);
    }
  }

  error(id, code, message) {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }
}

export function createMcpServer(options) {
  return new McpServer(options);
}
