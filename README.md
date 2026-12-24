# Zoom Action-Item Follow-Through

MVP plugin core. It captures a meeting decision with an owner and a due
date, carries unfinished items into the next meeting, works out which
reminders are due, and builds export payloads for Jira, Asana, Trello,
and Slack.

Local only for now. Nothing here calls the Zoom API, makes a network
request, or holds an API key. A host plugin (Zoom app, bot, or script)
feeds in meetings and items, then sends the payloads with its own
credentials.

Requires Node 18 or later. Zero dependencies.

## Run

```bash
npm test        # node --test, 17 tests
npm run demo    # end-to-end walkthrough printed to the terminal
```

## What it does

1. **Capture.** `captureActionItem` requires a decision, an owner, and a
   valid due date. An item missing any of the 3 is rejected instead of
   being stored half-formed. Priority, tags, and a description are
   optional. The title defaults to the decision text.
2. **Parse.** `parseTranscript` pulls `ACTION:` lines out of transcript
   or chat text, in either format:
   - `ACTION: Ship the pricing page | owner: Ash | due: 2026-12-30 | decision: Launch v1 pricing`
   - `ACTION: Book the venue @Priya due:2027-01-15`
3. **Carry over.** `carryUnfinishedToNextMeeting` moves every open item
   from one meeting to the next. The original is marked `carried`, so
   nothing counts twice. The new item links back with `carriedFromId`
   and an incremented `carryCount`. Done and cancelled items stay
   behind. Due dates are preserved, so a late item stays visibly
   overdue. Calling it twice carries nothing the second time.
4. **Reminders.** `dueReminders` lists open items that are overdue or
   due within a window (24 hours by default). `planReminders` schedules
   future sends at offsets before the due date (48, 24, and 2 hours by
   default) and drops sends already in the past. Planning only: the
   host owns scheduling and sending.
5. **Export.** Payload builders return the exact JSON body each service
   expects:
   - `toJiraPayload(item, { projectKey })` for `POST /rest/api/3/issue`,
     with an ADF description. The assignee is set only when the host
     passes a resolved `assigneeAccountId`.
   - `toAsanaPayload(item, { workspaceGid, projectGid })` for `POST /tasks`.
   - `toTrelloPayload(item, { idList, idMembers })` for `POST /1/cards`.
   - `toSlackPayload(item, { channel })` and
     `toSlackDigestPayload(items, { channel, heading })` for
     `chat.postMessage`, Block Kit with a plain-text fallback.
   - `exportAll(item, config)` builds only the targets the config
     covers, so a Slack-only setup does not fail over a missing Jira
     project key.

Every payload carries the decision, owner, due date, priority, source
meeting id, and a note when the item has been carried over before. No
payload contains a key, token, or secret; a test checks that.

## Example

```js
import { FollowThroughStore, parseTranscript, dueReminders } from "./src/index.js";

const store = new FollowThroughStore();
store.addMeeting({ id: "zoom_1", title: "Weekly sync", seriesId: "weekly" });
store.addMeeting({ id: "zoom_2", title: "Weekly sync", seriesId: "weekly" });

for (const parsed of parseTranscript(transcriptText)) {
  store.captureActionItem({ meetingId: "zoom_1", ...parsed });
}

const { carried } = store.carryUnfinishedToNextMeeting({
  fromMeetingId: "zoom_1",
  toMeetingId: "zoom_2",
});

const nudges = dueReminders(store.listActionItems(), { now: new Date(), withinHours: 24 });
const summary = store.getSummary({ seriesId: "weekly" });
// { total, open, done, cancelled, carried, overdue, completionRate }
```

## Persistence

The store is in memory. `store.toJSON()` returns a plain snapshot and
`FollowThroughStore.fromJSON(snapshot)` restores it, id sequence
included. Where the snapshot lives (file, database, Zoom app storage)
is the host's call.

## Layout

```
src/store.js       meetings, action items, carry-over, summary, snapshots
src/parse.js       ACTION line and transcript parsing
src/reminders.js   due-now checks and reminder planning
src/exporters.js   Jira, Asana, Trello, Slack payload builders
src/index.js       public exports
test/              node:test suites, one per module
examples/demo.js   runnable end-to-end demo
```

## Not in this MVP

- No Zoom API or webhook integration, no live meeting capture UI.
- No sending: reminders and exports are planned and built, not delivered.
- No owner identity resolution across services (Jira accountId, Asana
  gid, Trello member id, Slack user id). The host passes those in.
- No recurring-meeting discovery. The host says which meeting is next.
