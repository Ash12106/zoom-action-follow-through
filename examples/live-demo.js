import {LiveMeetingAnalyzer} from "../src/index.js";
const live=new LiveMeetingAnalyzer({meetingId:"zoom_live",onCandidate:c=>console.log("Candidate:",c)});
live.ingestMany([
 {speaker:"Ash",text:"Priya will ship the pricing page by tomorrow",at:"2026-12-24T10:00:00Z"},
 {speaker:"Priya",text:"I will send the recap by Friday",at:"2026-12-24T10:01:00Z"},
 {speaker:"Ash",text:"We decided to launch v1 pricing"}
]);
console.log(live.summary(), live.readyTasks());
