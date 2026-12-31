// The single page of the web UI. Everything from the server reaches the DOM through textContent.

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Karsa</title>
<style nonce="NONCE">
body{font:14px system-ui,sans-serif;margin:0;display:flex;height:100vh}
#side{width:280px;border-right:1px solid #ccc;padding:8px;overflow:auto}
#main{flex:1;display:flex;flex-direction:column;min-width:0}
#log{flex:1;overflow:auto;padding:10px;white-space:pre-wrap}
#bar{display:flex;gap:6px;padding:8px;border-top:1px solid #ccc}
button{cursor:pointer} .ev{color:#666} .err{color:#b00}
#perm{display:none;max-height:50vh;overflow:auto;border-top:1px solid #c90;background:#fff8e6}
.card{padding:8px;border-bottom:1px solid #ecd48a}
pre{white-space:pre-wrap;word-break:break-all;margin:6px 0;max-height:30vh;overflow:auto;background:#fff;padding:6px}
</style></head><body>
<div id="side"><h3>Sessions</h3><div id="list"></div>
<select id="mode"><option value="">mode: config default</option><!--modes--></select>
<button id="newbtn">New session in server folder</button></div>
<div id="main"><div id="log"></div>
<div id="perm"></div>
<form id="bar"><input id="text" size="60" placeholder="Message the agent…">
<button id="cancel" type="button">Cancel</button><button type="submit">Send</button></form></div>
<script nonce="NONCE">
let current=null, live=false, es=null;
const params=new URLSearchParams(location.search);
const token=params.get("token")||sessionStorage.getItem("karsa-token")||"";
if(params.get("token")){sessionStorage.setItem("karsa-token",token);params.delete("token");const q=params.toString();history.replaceState(null,"",location.pathname+(q?"?"+q:""));}
const $=id=>document.getElementById(id);
const cards=new Map();
async function api(path,opts={}){const r=await fetch(path,{...opts,headers:{"content-type":"application/json","x-karsa-token":token}});if(!r.ok)throw new Error(await r.text());return r.json();}
const post=(path,body)=>api(path,{method:"POST",body:JSON.stringify(body)});
const path=(id,sub)=>"/api/sessions/"+encodeURIComponent(id)+(sub?"/"+sub:"");
function el(tag,text,cls){const d=document.createElement(tag);if(cls)d.className=cls;if(text!==undefined)d.textContent=text;return d;}
// Follows the end only for someone who is there: reading further up is not interrupted.
function add(node){const l=$("log"),up=l.scrollHeight-l.scrollTop-l.clientHeight>40;l.appendChild(node);if(!up)l.scrollTop=1e9;}
function line(s,cls){add(el("div",s,cls));}
const fail=e=>line(String(e),"err");
async function refresh(){const d=await api("/api/sessions");$("list").innerHTML="";for(const s of d.sessions){const b=el("button",s.sessionId+" "+(s.title||""));b.onclick=()=>open(s.sessionId);$("list").appendChild(b);}}
function drop(id){const c=cards.get(id);if(!c)return;c.remove();cards.delete(id);if(!cards.size)$("perm").style.display="none";}
function disconnect(){if(es){es.close();es=null;}live=false;for(const id of [...cards.keys()])drop(id);}
function connect(id){disconnect();current=id;live=true;
es=new EventSource(path(id,"events")+"?after=&slim=1&token="+encodeURIComponent(token));
es.addEventListener("agent",e=>onEvent(JSON.parse(e.data)));
es.addEventListener("permission",e=>showPerm(JSON.parse(e.data)));
es.addEventListener("ask_user",e=>showAsk(JSON.parse(e.data)));
es.addEventListener("resolved",e=>drop(JSON.parse(e.data).id));
es.addEventListener("closed",()=>disconnect());
es.addEventListener("stream",e=>{if(!JSON.parse(e.data).resumed)line("The connection was lost for a while: some output is missing here.","ev");});
es.addEventListener("notice",e=>line(JSON.parse(e.data),"ev"));
return new Promise(ok=>{es.addEventListener("open",ok);es.addEventListener("error",ok);});}
async function open(id){disconnect();current=id;$("log").innerHTML="";
try{await api(path(id));}catch(e){if(current===id)line("Session "+id+" resumes when you send a message.","ev");return;}
if(current===id)await connect(id);}
function onEvent(ev){if(ev.type==="message_update"&&ev.delta&&ev.delta.type==="text_delta")add(document.createTextNode(ev.delta.text));
else if(ev.type==="tool_execution_start")line("> "+ev.toolName,"ev");
else if(ev.type==="tool_execution_end")line(ev.isError?"  error":"  ok","ev");
else if(ev.type==="retry")line("Provider "+(ev.status||"unreachable")+", trying again in "+Math.ceil(ev.delayMs/1000)+" s ("+ev.attempt+"/"+ev.max+")","ev");
else if(ev.type==="agent_end"&&ev.stopReason!=="end_turn")line("["+ev.stopReason+"]","err");}
function card(id){drop(id);const c=el("div",undefined,"card");cards.set(id,c);$("perm").appendChild(c);$("perm").style.display="block";return c;}
function button(parent,label,action){const b=el("button",label);b.type="button";b.onclick=action;parent.appendChild(b);}
function answer(sub,id,body){return post(path(current,sub),{id,...body}).then(()=>drop(id)).catch(fail);}
function showPerm(req){const c=card(req.id);c.appendChild(el("div","Permission needed: "+req.summary));
if(req.detail)c.appendChild(el("pre",req.detail));
let note;if(req.options.some(o=>o.kind==="reject_once")){note=el("input");note.placeholder="Why reject? (optional)";c.appendChild(note);}
for(const o of req.options)button(c,o.name,()=>{const why=o.kind==="reject_once"&&note.value.trim();return answer("permission",req.id,why?{optionId:o.id,feedback:why}:{optionId:o.id});});}
function showAsk(q){const c=card(q.id);c.appendChild(el("div",q.question));const options=q.options||[];
for(const o of options)button(c,o.label,()=>answer("ask_user",q.id,{optionId:o.id}));
if(q.allowFreeText!==false||!options.length){const i=el("input");i.placeholder="Your answer";c.appendChild(i);
const send=()=>{if(i.value.trim())return answer("ask_user",q.id,{text:i.value});};
i.onkeydown=e=>{if(e.key==="Enter")send();};button(c,"Answer",send);}
button(c,"Skip",()=>answer("ask_user",q.id,{cancelled:true}));}
$("newbtn").onclick=async()=>{try{const m=$("mode").value;const d=await post("/api/sessions",m?{mode:m}:{});$("log").innerHTML="";await connect(d.sessionId);await refresh();}catch(e){fail(e);}};
$("cancel").onclick=async()=>{if(current&&live)await post(path(current,"cancel"),{}).catch(fail);};
$("bar").onsubmit=async e=>{e.preventDefault();if(!current){line("open a session first","err");return;}const t=$("text").value;if(!t.trim())return;$("text").value="";line("\\n> "+t);
try{if(!live){const wanted=current;const d=await post("/api/sessions",{resumeId:wanted});if(current!==wanted)return;await connect(d.sessionId);}
const r=await post(path(current,"prompt"),{text:t});
if(r.handled)line(r.output||"done","ev");
else if(r.mode==="steer")line("queued","ev");
else if(r.stopReason&&r.stopReason!=="end_turn")line("stopped: "+r.stopReason+(r.explanation?" ("+r.explanation+")":""),"err");}catch(err){fail(err);}};
refresh().catch(fail);
</script></body></html>`;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

export function renderPage(nonce: string, modes: readonly string[]): string {
  // Mode names come from the config's table keys: any text is possible.
  const options = modes.map((m) => `<option>${m.replace(/[&<>"]/g, (c) => ENTITIES[c]!)}</option>`).join("");
  return PAGE.replaceAll("NONCE", nonce).replace("<!--modes-->", () => options);
}
