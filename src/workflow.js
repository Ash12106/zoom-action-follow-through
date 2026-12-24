import {toJiraPayload,toAsanaPayload,toTrelloPayload,toSlackPayload} from './exporters.js';
export async function importTasks(tasks,{target,config={},fetchImpl=globalThis.fetch}={}){
  if(!Array.isArray(tasks))throw new TypeError('tasks must be array'); const results=[];
  for(const task of tasks){ try{ results.push({task:task.title,ok:true,result:await importOne(task,{target,config,fetchImpl})}); }
    catch(e){results.push({task:task.title,ok:false,error:e.message});} }
  return {total:tasks.length,imported:results.filter(r=>r.ok).length,failed:results.filter(r=>!r.ok).length,results};
}
async function post(fetchImpl,url,headers,body){const r=await fetchImpl(url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}); if(!r.ok)throw new Error(`${r.status} ${await r.text?.()||''}`.trim()); return r.json?await r.json():null;}
export async function importOne(task,{target,config={},fetchImpl=globalThis.fetch}={}){
  const item=normalize(task,config.meetingId);
  if(target==='jira'){ if(!config.baseUrl||!config.email||!config.apiToken)throw new TypeError('Jira baseUrl/email/apiToken required from company');
    const auth=Buffer.from(`${config.email}:${config.apiToken}`).toString('base64');
    return post(fetchImpl,`${config.baseUrl.replace(/\/$/,'')}/rest/api/3/issue`,{authorization:`Basic ${auth}`},toJiraPayload(item,config)); }
  if(target==='asana'){ if(!config.accessToken)throw new TypeError('Asana accessToken required'); return post(fetchImpl,'https://app.asana.com/api/1.0/tasks',{authorization:`Bearer ${config.accessToken}`},toAsanaPayload(item,config)); }
  if(target==='trello'){ if(!config.apiKey||!config.token)throw new TypeError('Trello apiKey/token required'); return post(fetchImpl,`https://api.trello.com/1/cards?key=${encodeURIComponent(config.apiKey)}&token=${encodeURIComponent(config.token)}`,{},toTrelloPayload(item,config)); }
  if(target==='slack'){ if(!config.botToken)throw new TypeError('Slack botToken required'); return post(fetchImpl,'https://slack.com/api/chat.postMessage',{authorization:`Bearer ${config.botToken}`},toSlackPayload(item,config)); }
  if(target==='webhook'){ if(!config.url)throw new TypeError('webhook url required'); return post(fetchImpl,config.url,config.headers||{},{event:'meeting.action_item.created',task:item}); }
  throw new TypeError(`unknown target ${target}`);
}
function normalize(t,meetingId='live-meeting'){return {id:t.id||`live_${Math.abs(hash(t.title))}`,meetingId:t.meetingId||meetingId,decision:t.decision||t.title,title:t.title,description:t.description||null,owner:typeof t.owner==='string'?{name:t.owner,email:null}:t.owner,due:new Date(t.due).toISOString(),priority:t.priority||'normal',tags:t.tags||[],status:'open',carryCount:0};}
function hash(s){let h=0;for(const c of String(s))h=(h*31+c.charCodeAt(0))|0;return h;}
