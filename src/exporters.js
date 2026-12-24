/**
 * Export payload builders for Jira, Asana, Trello, and Slack.
 *
 * Each function returns the JSON body a host plugin would POST to that
 * service. Nothing here makes a network call and nothing takes or
 * embeds an API key, token, or secret: authentication stays with the
 * host, which adds its own headers when it sends the payload.
 * Account-specific ids (project key, list id, workspace gid) are
 * explicit config arguments, never guessed.
 */

function requireConfig(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} is required to build this payload`);
  }
  return value.trim();
}

function checkItem(item) {
  if (!item || typeof item.title !== "string" || typeof item.due !== "string") {
    throw new TypeError("item must be an action item with title and due");
  }
}

function notesText(item) {
  const lines = [
    `Decision: ${item.decision}`,
    `Owner: ${item.owner.name}${item.owner.email ? ` <${item.owner.email}>` : ""}`,
    `Due: ${item.due.slice(0, 10)}`,
    `Priority: ${item.priority}`,
  ];
  if (item.description) lines.push("", item.description);
  if (item.carryCount > 0) {
    lines.push("", `Carried over from ${item.carryCount} earlier meeting(s) unfinished.`);
  }
  lines.push("", `Source: Zoom meeting ${item.meetingId}, action item ${item.id}`);
  return lines.join("\n");
}

function adfParagraphs(text) {
  return text.split("\n").map((line) => ({
    type: "paragraph",
    content: line === "" ? [] : [{ type: "text", text: line }],
  }));
}

/** Jira Cloud REST v3 create-issue body: POST /rest/api/3/issue */
export function toJiraPayload(item, { projectKey, issueType = "Task", assigneeAccountId = null } = {}) {
  checkItem(item);
  const fields = {
    project: { key: requireConfig(projectKey, "projectKey") },
    summary: item.title,
    issuetype: { name: issueType },
    duedate: item.due.slice(0, 10),
    description: { type: "doc", version: 1, content: adfParagraphs(notesText(item)) },
    labels: ["zoom-action-item", ...item.tags],
  };
  // Jira needs an accountId, not a name. Only set it when the host has
  // resolved the owner to one; never fabricate it from the name.
  if (assigneeAccountId) fields.assignee = { accountId: assigneeAccountId };
  return { fields };
}

/** Asana REST create-task body: POST /tasks */
export function toAsanaPayload(
  item,
  { workspaceGid, projectGid = null, assigneeGid = null } = {},
) {
  checkItem(item);
  const data = {
    name: item.title,
    notes: notesText(item),
    due_on: item.due.slice(0, 10),
    workspace: requireConfig(workspaceGid, "workspaceGid"),
  };
  if (projectGid) data.projects = [projectGid];
  if (assigneeGid) data.assignee = assigneeGid;
  return { data };
}

/** Trello REST create-card body: POST /1/cards */
export function toTrelloPayload(item, { idList, idMembers = [] } = {}) {
  checkItem(item);
  if (!Array.isArray(idMembers)) throw new TypeError("idMembers must be an array");
  return {
    idList: requireConfig(idList, "idList"),
    name: item.title,
    desc: notesText(item),
    due: item.due,
    idMembers,
    labels: item.tags,
  };
}

/** Slack chat.postMessage body with Block Kit blocks for one item. */
export function toSlackPayload(item, { channel } = {}) {
  checkItem(item);
  return {
    channel: requireConfig(channel, "channel"),
    text: `Action item: ${item.title} (owner: ${item.owner.name}, due ${item.due.slice(0, 10)})`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "Zoom action item" },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*${item.title}*\nDecision: ${item.decision}` },
        fields: [
          { type: "mrkdwn", text: `*Owner:*\n${item.owner.name}` },
          { type: "mrkdwn", text: `*Due:*\n${item.due.slice(0, 10)}` },
          { type: "mrkdwn", text: `*Priority:*\n${item.priority}` },
          { type: "mrkdwn", text: `*Status:*\n${item.status}` },
        ],
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `Meeting ${item.meetingId} · item ${item.id}${
              item.carryCount > 0 ? ` · carried ${item.carryCount}x` : ""
            }`,
          },
        ],
      },
    ],
  };
}

/** One Slack message listing several items, e.g. the carried-over set. */
export function toSlackDigestPayload(items, { channel, heading = "Open action items" } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  const lines = items.map(
    (item) =>
      `• *${item.title}* — ${item.owner.name}, due ${item.due.slice(0, 10)}${
        item.carryCount > 0 ? ` (carried ${item.carryCount}x)` : ""
      }`,
  );
  return {
    channel: requireConfig(channel, "channel"),
    text: `${heading}: ${items.length} item(s)`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: heading } },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: lines.length > 0 ? lines.join("\n") : "Nothing open. All caught up.",
        },
      },
    ],
  };
}

/**
 * Build every payload the config supports. A target is included only
 * when its required config is present, so a Slack-only setup does not
 * throw over a missing Jira project key.
 */
export function exportAll(item, config = {}) {
  const payloads = {};
  if (config.jira?.projectKey) payloads.jira = toJiraPayload(item, config.jira);
  if (config.asana?.workspaceGid) payloads.asana = toAsanaPayload(item, config.asana);
  if (config.trello?.idList) payloads.trello = toTrelloPayload(item, config.trello);
  if (config.slack?.channel) payloads.slack = toSlackPayload(item, config.slack);
  return payloads;
}
