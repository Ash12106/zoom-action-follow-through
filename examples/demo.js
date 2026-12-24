import {
  FollowThroughStore,
  parseTranscript,
  dueReminders,
  toSlackDigestPayload,
  exportAll,
} from "../src/index.js";

const store = new FollowThroughStore();
store.addMeeting({ id: "zoom_2026_12_21", title: "Weekly sync", seriesId: "weekly-sync" });
store.addMeeting({ id: "zoom_2026_12_28", title: "Weekly sync", seriesId: "weekly-sync" });

const transcript = `
We agreed to launch v1 pricing this month.
ACTION: Ship the pricing page | owner: Ash | due: 2026-12-30 | decision: Launch v1 pricing
ACTION: Book the venue @Priya due:2026-12-24
ACTION: Send the recap @Ash due:2026-12-22
`;

for (const parsed of parseTranscript(transcript)) {
  store.captureActionItem({ meetingId: "zoom_2026_12_21", ...parsed });
}

// One item finished before the next meeting; the rest carry over.
const recap = store.listActionItems({ ownerName: "Ash" }).find((i) => i.title.includes("recap"));
store.completeActionItem(recap.id, { completedAt: "2026-12-22T18:00:00Z" });

const { carried, skipped } = store.carryUnfinishedToNextMeeting({
  fromMeetingId: "zoom_2026_12_21",
  toMeetingId: "zoom_2026_12_28",
  at: "2026-12-28T10:00:00Z",
});
console.log(`Carried ${carried.length} unfinished item(s); skipped ${skipped.length} finished item(s).`);

console.log("\nReminders due now:");
for (const reminder of dueReminders(store.listActionItems(), { now: "2026-12-28T10:00:00Z" })) {
  console.log(`- [${reminder.kind}] ${reminder.message}`);
}

console.log("\nSummary:", store.getSummary({ now: "2026-12-28T10:00:00Z", seriesId: "weekly-sync" }));

console.log("\nSlack digest payload:");
console.log(JSON.stringify(toSlackDigestPayload(carried, { channel: "#ops", heading: "Carried into this week" }), null, 2));

console.log("\nExport payloads for the first carried item (no API keys, host sends them):");
console.log(
  JSON.stringify(
    exportAll(carried[0], {
      jira: { projectKey: "OPS" },
      asana: { workspaceGid: "ws_example" },
      trello: { idList: "list_example" },
      slack: { channel: "#ops" },
    }),
    null,
    2,
  ),
);
