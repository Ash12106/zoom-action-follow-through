const DAY = 86400000;
export function resolveDue(text, now=new Date()){
  const s=String(text).toLowerCase(); const d=new Date(now);
  const iso=s.match(/\b(20\d\d-\d\d-\d\d)\b/); if(iso) return iso[1];
  if(/\btoday\b/.test(s)) return d.toISOString().slice(0,10);
  if(/\btomorrow\b/.test(s)) return new Date(d.getTime()+DAY).toISOString().slice(0,10);
  const inDays=s.match(/\bin (\d+) days?\b/); if(inDays) return new Date(d.getTime()+Number(inDays[1])*DAY).toISOString().slice(0,10);
  const days={sunday:0,monday:1,tuesday:2,wednesday:3,thursday:4,friday:5,saturday:6};
  const m=s.match(/\b(?:by|on|before) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if(m){ let delta=(days[m[1]]-d.getUTCDay()+7)%7; if(delta===0)delta=7; return new Date(d.getTime()+delta*DAY).toISOString().slice(0,10); }
  return null;
}
export function extractFromUtterance({speaker,text,at=new Date()}={}){
  if(!text) return null; const clean=String(text).trim();
  const decision=/\b(we decided|decision:|agreed to|we will go with)\b/i.test(clean);
  const self=clean.match(/^I(?:'ll| will)\s+(.+)$/i); const action=self||clean.match(/^([A-Z][\w.-]*(?: [A-Z][\w.-]*)?)(?:,| will| please| needs? to| should)\s+(.+)$/);
  if(!action && !decision) return null;
  let owner=speaker||null, task=clean;
  if(action){ if(self) {owner=speaker; task=action[1];} else {owner=action[1]; task=action[2];} }
  task=task.replace(/\b(by|on|before) (today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|20\d\d-\d\d-\d\d).*$/i,'').replace(/[.!]+$/,'').trim();
  task=task.charAt(0).toUpperCase()+task.slice(1);
  return {type:decision&&!action?'decision':'action',title:task,decision:clean,owner,due:resolveDue(clean,at),sourceText:clean,speaker:speaker||null,at:new Date(at).toISOString(),confidence:action?0.75:0.65,needsReview:!owner||!resolveDue(clean,at)};
}
export class LiveMeetingAnalyzer{
  constructor({meetingId,now=()=>new Date(),onCandidate=null}={}){this.meetingId=meetingId;this.now=now;this.onCandidate=onCandidate;this.seen=new Set();this.candidates=[];this.transcript=[];}
  ingest(segment={}){ const text=String(segment.text||'').trim(); if(!text)return null;
    const key=`${segment.speaker||''}|${text.toLowerCase()}`; if(this.seen.has(key))return null; this.seen.add(key);
    const at=segment.at||this.now(); this.transcript.push({speaker:segment.speaker||null,text,at:new Date(at).toISOString()});
    const c=extractFromUtterance({speaker:segment.speaker,text,at}); if(c){c.meetingId=this.meetingId;this.candidates.push(c);this.onCandidate?.(c);} return c; }
  ingestMany(segments){return segments.map(s=>this.ingest(s)).filter(Boolean);}
  readyTasks(){return this.candidates.filter(c=>c.type==='action'&&c.owner&&c.due);}
  needsReview(){return this.candidates.filter(c=>c.needsReview);}
  summary(){return {segments:this.transcript.length,candidates:this.candidates.length,ready:this.readyTasks().length,needsReview:this.needsReview().length};}
}
