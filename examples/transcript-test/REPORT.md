# Public transcript test: zoom-action-follow-through

Date analysed: 24 Dec 2026, 12:00 IST reference time. Re-run after extraction fixes (v0.6.0).

## Source

- QMSum validation split: https://huggingface.co/datasets/NouFay/QMSum/resolve/main/val.jsonl
- Upstream: https://github.com/Yale-LILY/QMSum
- Meeting index 13, AMI product-design meeting, 661 speaker turns.
- Participants: Project Manager, Industrial Designer, Marketing, User Interface.

Run again:

```bash
cd ~/workspace/global-plugins/zoom-action-follow-through
node examples/transcript-test/analyze-qmsum.mjs
npm test
```

Plugin tests: 55/55 pass.

## Results after fixes

| Mode | Input | After dedupe | Candidates | Actions | Decisions | Ready | Needs review |
|---|---:|---:|---:|---:|---:|---:|---:|
| Raw transcript turns | 661 | 480 | 20 | 13 | 7 | 0 | 20 |
| Sentence-split, caption-like | 787 | 560 | 20 | 13 | 7 | 0 | 20 |

Before fixes: raw 1 candidate, caption-like 94 false-positive candidates with discourse-word owners (Yeah, Okay, So, Right, Sorry, Wood). Now both modes agree at 20, because the plugin splits long turns into sentences itself, strips AMI markers (`{vocalsound}`, `{disfmarker}`, `{gap}`), normalises spaced punctuation, and only accepts comma-assignment owners that match a known participant/role.

## Ground-truth assignments: all 5 captured

1. Industrial Designer: work on look and feel design ("is gonna work").
2. User Interface: work on user interface design ("User Interface Designer will work").
3. Marketing: work on product evaluation ("Marketing Expert is going to work").
4. Industrial Designer + User Interface: work together on prototype (joint "two designers").
5. Owner uncertain: put presentation in project documents folder ("anyone who hasn't put...").

All 5 carry implicit due 2026-12-24 (before the next meeting) and stay needs-review. None became ready without reviewer confirmation.

## Decisions captured (7, separate from actions, short titles)

Include voice recognition; Double curved surface; No hand dynamos; Keep as an option (subject implicit, flagged); No flat case; No wood; Use simple battery, the advanced chip.

Still missed without BYOK AI: LCD/spinning wheel, wind dynamo wording, kinetic-energy option subject, spongy material, interchangeable cases, curved-case/rubber-button summary across turns.

## Follow-up proposal

"Thirty minutes before our next meeting" now parses as relative start: 2026-12-24T07:00:00Z (12:30 IST, +30 min), confidence 0.85. Duration 30 minutes is the default, not parsed from that phrase. Attendees are the 4 participants; agenda/tasks include the action candidates for reviewer approval.

## Quality

QMSum has no ASR confidence, so all 661 segments are labelled `confidenceSource: defaulted` / `unknownConfidence: 661`. The 0.793 average is a default-based score, not measured caption quality.

## Remaining noise

8 of 13 actions are presentation narration ("I'll use the whiteboard", "I'll rub that out") with no due date. They stay needs-review, so nothing false reaches Jira, but reviewer load remains. Next fix: down-rank self-narration without a due date or deliverable verb.
