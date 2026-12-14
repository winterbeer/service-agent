import { esc } from "./util";

const BASE_CSS = `
*{box-sizing:border-box}body{margin:0;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1d2433}
header{background:#1f4e79;color:#fff;padding:14px 16px}header h1{margin:0;font-size:18px}header p{margin:2px 0 0;opacity:.85;font-size:13px}
main{max-width:720px;margin:0 auto;padding:12px}
.card{background:#fff;border:1px solid #dde2ea;border-radius:12px;padding:14px;margin:12px 0}
.meta{font-size:12px;color:#5b6576;margin-bottom:6px}.q{font-weight:600;margin:4px 0 10px}
.ev{font-size:13px;color:#5b6576;background:#f2f4f7;border-radius:8px;padding:8px;margin-bottom:10px}
button{font:inherit;border:0;border-radius:10px;padding:12px 14px;cursor:pointer}
.rec{background:#c62828;color:#fff;width:100%;font-weight:600}.rec.on{background:#7f1d1d}
.ok{background:#1f7a3e;color:#fff}.sec{background:#e7ebf1;color:#1d2433}
textarea{width:100%;min-height:90px;font:inherit;padding:10px;border:1px solid #c9d1dc;border-radius:10px;margin:10px 0}
.row{display:flex;gap:8px;flex-wrap:wrap}.row button{flex:1}
.done{opacity:.55}.status{font-size:13px;margin-top:6px;color:#5b6576}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{border-bottom:1px solid #e3e7ee;padding:6px;text-align:left;vertical-align:top}
pre{white-space:pre-wrap;background:#f2f4f7;padding:10px;border-radius:8px;font-size:13px}
a{color:#1f4e79}`;

export function voicePage(branch: string, branchName: string, coordinator: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content"><title>${esc(branchName)} – Live chat</title>
<style>
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#ece5dd;color:#1d2433;display:flex;flex-direction:column;height:100dvh}
header{background:#1f4e79;color:#fff;padding:10px 14px;flex-shrink:0}
header h1{margin:0;font-size:16px}
.st{font-size:12px;opacity:.9;margin-top:2px;display:flex;align-items:center;gap:6px}
.dot{width:8px;height:8px;border-radius:50%;background:#9aa5b1}.dot.on{background:#4ade80}
#log{flex:1;overflow-y:auto;padding:12px 10px;display:flex;flex-direction:column;gap:6px}
.m{max-width:82%;padding:8px 11px;border-radius:12px;box-shadow:0 1px 1px rgba(0,0,0,.08);word-wrap:break-word;white-space:normal}
.m.agent{align-self:flex-start;background:#fff;border-top-left-radius:3px}
.m.coordinator{align-self:flex-end;background:#dcf8c6;border-top-right-radius:3px}
.chip{font-size:11px;font-weight:600;color:#1f4e79;margin-bottom:3px}
.tm{font-size:10px;color:#8a94a6;text-align:right;margin-top:2px}
.note{align-self:center;font-size:12px;color:#5b6576;background:#fff8;border-radius:8px;padding:4px 10px;text-align:center}
.typing{align-self:flex-start;font-size:13px;color:#1f4e79;background:#fff;border-radius:12px;padding:7px 12px;box-shadow:0 1px 1px rgba(0,0,0,.08)}
.typing .dots span{display:inline-block;width:6px;height:6px;margin-right:3px;border-radius:50%;background:#1f4e79;animation:b 1.2s infinite}
.typing .dots span:nth-child(2){animation-delay:.2s}.typing .dots span:nth-child(3){animation-delay:.4s}
@keyframes b{0%,80%,100%{opacity:.25}40%{opacity:1}}
.tk{margin-left:3px;color:#8a94a6}.tk.rd{color:#34b7f1}
#bar{background:#f6f6f6;padding:8px;display:flex;gap:6px;align-items:flex-end;flex-shrink:0;border-top:1px solid #ddd}
#txt{flex:1;border:1px solid #d6d6d6;border-radius:20px;padding:9px 13px;font:inherit;resize:none;outline:none;max-height:120px;min-height:40px}
.rb{width:42px;height:42px;border-radius:50%;border:0;font-size:18px;cursor:pointer;flex-shrink:0}
#mic{background:#e4e9f0}#mic.on{background:#c62828;color:#fff}
#send{background:#1f4e79;color:#fff}
#hint{font-size:11px;color:#5b6576;padding:0 12px 4px;background:#f6f6f6;min-height:4px}
</style></head><body>
<header><h1>${esc(branchName)} service desk</h1>
<div class="st"><span class="dot" id="dot"></span><span id="stx">Connecting…</span></div></header>
<div id="log"></div>
<div id="hint"></div>
<div id="bar">
<button class="rb" id="mic" title="Speak">🎤</button>
<textarea id="txt" rows="1" placeholder="Type or tap 🎤 to speak (Hindi / Hinglish / English)"></textarea>
<button class="rb" id="send" title="Send">➤</button>
</div>
<script>
var API=location.pathname.replace(/\\/$/,'')+'/api';
var log=document.getElementById('log'),txt=document.getElementById('txt'),hint=document.getElementById('hint');
var dot=document.getElementById('dot'),stx=document.getElementById('stx'),mic=document.getElementById('mic');
var lastId=0,online=false,waiting=false,timer=null,rec=null,chunks=[],raw='',typingEl=null,lastRtt=0,readUpTo=0,ticks={},typingT0=0,typingTimer=null,state='';

function escH(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function hhmm(iso){try{return new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}catch(e){return '';}}
function nearBottom(){return log.scrollHeight-log.scrollTop-log.clientHeight<120;}

var today=new Date().toDateString(),hidOld=false;
function add(m){
  if(new Date(m.ts).toDateString()!==today){
    if(!hidOld){hidOld=true;var n=document.createElement('div');n.className='note';n.textContent='Earlier days are hidden. Showing today only.';log.appendChild(n);}
    return;
  }
  var d=document.createElement('div');d.className='m '+(m.role==='agent'?'agent':'coordinator');
  var chip=m.ticket_id?'<div class="chip">'+escH(m.company||'')+(m.company?' · ':'')+escH(m.ticket_id)+'</div>':'';
  var tk=m.role==='agent'?'':'<span class="tk" data-id="'+m.id+'">✓</span>';
  d.innerHTML=chip+escH(m.text).replace(/\\n/g,'<br>')+'<div class="tm">'+(m.via==='voice'?'🎤 ':'')+hhmm(m.ts)+tk+'</div>';
  log.appendChild(d);
  if(m.role!=='agent')ticks[m.id]=d.querySelector('.tk');
}
// mode: '' (hide), 'read' (got his message, about to write), 'typing' (writing, with a running timer)
function setTyping(mode,secs){
  if(!mode){if(typingEl){typingEl.remove();typingEl=null;}clearInterval(typingTimer);typingTimer=null;state='';return;}
  if(!typingEl){typingEl=document.createElement('div');typingEl.className='typing';log.appendChild(typingEl);log.scrollTop=log.scrollHeight;}
  if(mode==='typing'){
    var t0=Date.now()-(secs||0)*1000;if(state!=='typing'||Math.abs(t0-typingT0)>2500)typingT0=t0;
    var draw=function(){if(!typingEl)return;var s=Math.max(0,Math.round((Date.now()-typingT0)/1000));
      typingEl.innerHTML='<span class="dots"><span></span><span></span><span></span></span> Assistant is typing'+(s>=2?' · '+s+'s':'')+'…';};
    draw();if(!typingTimer)typingTimer=setInterval(draw,1000);
  }else{typingEl.innerHTML='<span class="dots"><span></span><span></span><span></span></span> Delivered · assistant is reading…';clearInterval(typingTimer);typingTimer=null;}
  state=mode;
}
function markRead(id){
  if(!id||id<=readUpTo)return;readUpTo=id;
  for(var k in ticks){if(+k<=id&&ticks[k]){ticks[k].textContent='✓✓';ticks[k].className='tk rd';delete ticks[k];}}
}
function setPresence(p){
  online=!!p.online;dot.className='dot'+(online?' on':'');
  stx.textContent=online?('Assistant online'+(p.live_until?' · until '+hhmm(p.live_until):'')):'Assistant offline · your messages will be read when it is back';
  if(!online)setTyping('');
}

async function poll(){
  try{
    var t0=performance.now();
    var r=await fetch(API+'/chat?after='+lastId+(lastRtt?'&rtt='+lastRtt:''),{cache:'no-store'});var j=await r.json();
    lastRtt=Math.round(performance.now()-t0);
    var stick=nearBottom()||lastId===0,gotAgent=false,msgs=j.messages||[];
    if(msgs.length&&typingEl){typingEl.remove();typingEl=null;state='';}
    msgs.forEach(function(m){add(m);lastId=Math.max(lastId,m.id);if(m.role==='agent')gotAgent=true;});
    if(gotAgent)waiting=false;
    setPresence(j);markRead(j.read_up_to);
    if(online&&j.agent_state==='typing'){waiting=true;setTyping('typing',j.typing_seconds);}
    else if(online&&waiting&&readUpTo>=lastMine())setTyping('read');
    else if(online&&waiting)setTyping('');
    else setTyping('');
    if(lastId===0&&!log.querySelector('.m')&&!log.querySelector('.empty0')){var e0=document.createElement('div');e0.className='note empty0';e0.textContent='No messages yet today.';log.appendChild(e0);}
    if(false){var n=document.createElement('div');n.className='note';n.textContent='No messages yet.';log.appendChild(n);}
    if(stick)log.scrollTop=log.scrollHeight;
  }catch(e){stx.textContent='No connection, retrying…';}
  clearTimeout(timer);timer=setTimeout(poll,document.hidden?15000:(online?(waiting?800:2000):10000));
}
function lastMine(){var n=0;for(var k in ticks)n=Math.max(n,+k);return n||readUpTo;}
document.addEventListener('visibilitychange',function(){if(!document.hidden)poll();});

async function send(){
  var t=txt.value.trim();if(!t)return;
  txt.value='';hint.textContent='';var via=raw?'voice':'typed',rr=raw.trim();raw='';
  var r=await fetch(API+'/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:t,via:via,raw_transcript:rr||null})});
  var j=await r.json();
  if(!j.ok){txt.value=t;hint.textContent='Not sent: '+(j.error||'error');return;}
  waiting=true;poll();
}
document.getElementById('send').onclick=send;
txt.addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send();}});

mic.onclick=async function(){
  if(rec&&rec.state==='recording'){rec.stop();return;}
  try{
    var stream=await navigator.mediaDevices.getUserMedia({audio:true});
    chunks=[];rec=new MediaRecorder(stream);
    rec.ondataavailable=function(e){chunks.push(e.data);};
    rec.onstop=async function(){
      stream.getTracks().forEach(function(t){t.stop();});
      mic.className='rb';mic.textContent='🎤';
      var blob=new Blob(chunks,{type:rec.mimeType||'audio/webm'});
      if(blob.size>3000000){hint.textContent='Too long, keep it under 2 minutes.';return;}
      hint.textContent='Converting speech to text…';
      try{
        var r=await fetch(API+'/transcribe',{method:'POST',headers:{'Content-Type':blob.type},body:blob});var j=await r.json();
        if(j.text){txt.value=(txt.value?txt.value+' ':'')+j.text;raw+=' '+j.text;hint.textContent='Check the text, fix it if needed, then send ➤';txt.focus();}
        else hint.textContent='Could not convert ('+(j.error||'error')+'). You can type instead.';
      }catch(e){hint.textContent='Could not convert. You can type instead.';}
    };
    rec.start();mic.className='rb on';mic.textContent='⏹';hint.textContent='Speak now, tap ⏹ to stop.';
  }catch(e){hint.textContent='Microphone not available. You can type instead.';}
};
poll();
</script></body></html>`;
}

export function adminHome(secret: string, branches: { code: string; name: string; stats: any }[]): string {
  const rows = branches.map((b) => `<tr><td><a href="/admin/${esc(secret)}/${esc(b.code)}">${esc(b.code)} – ${esc(b.name)}</a></td>
    <td>${esc(b.stats?.active)}</td><td>${esc(b.stats?.open_questions)}</td><td>${esc(b.stats?.unprocessed_answers)}</td>
    <td>${esc(b.stats?.needs_review)}</td><td>${esc(b.stats?.escalated)}</td><td>${esc(b.stats?.last_run?.run_date ?? "-")}</td></tr>`).join("");
  return page("Admin", `<div class="card"><table><tr><th>Branch</th><th>Active</th><th>Open Qs</th><th>Answers waiting</th><th>Needs review</th><th>Escalated</th><th>Last run</th></tr>${rows}</table></div>`);
}

export function adminBranch(secret: string, code: string, name: string, reports: any[], reviews: any[], link?: string, playbook: any[] = [], people: any[] = [], drafts: any[] = [], speed: any = null, escalated: any[] = [], review: any = null): string {
  const base = `/admin/${esc(secret)}/${esc(code)}`;
  const slot = (s: any) => (s?.value ? esc(s.value) : "<i>?</i>");
  const ws = drafts.map((w) => `<tr><td>${esc(w.ticket_id)}<br><small>${esc(w.company ?? "")}</small></td><td>${esc(w.status)}</td>
    <td>What: ${slot(w.slots?.what)}<br>Who: ${slot(w.slots?.who)}<br>When: ${slot(w.slots?.when)}</td>
    <td>${esc(w.open_issues ?? "")}<br><small>next: ${esc(w.next_move ?? "")}</small></td></tr>`).join("");
  const notes = playbook.map((n) => `<tr><td>${esc(n.category)}</td><td>${esc(n.note)}</td>
    <td><form method="post" action="${base}/delete-note/${n.id}"><button class="sec">Remove</button></form></td></tr>`).join("");
  const ppl = people.map((p) => `<tr><td><b>${esc(p.name)}</b>${p.aliases?.length ? `<br><small>${esc(p.aliases.join(", "))}</small>` : ""}</td><td>${esc(p.role)}</td>
    <td>${esc(p.note ?? "")}<br><small>${esc(p.source ?? "")}</small></td>
    <td><form method="post" action="${base}/delete-person/${p.id}"><button class="sec">Remove</button></form></td></tr>`).join("");
  const roleOpts = ["Engineer", "Coordinator", "Spares", "Purchase", "Electronic dept", "Motor dept", "Customer contact", "Vendor", "Accounts", "Management", "Other branch", "Other"]
    .map((r) => `<option>${r}</option>`).join("");
  const rep = reports.map((r) => `<div class="card"><div class="meta">Report #${r.id} · ${esc(r.report_date)} · <b>${esc(r.status)}</b>${r.status === "sent" ? " · sent " + esc(String(r.approved_at ?? "").slice(0, 16).replace("T", " ")) + " UTC" : ""}</div>
    <div class="md">${mdToHtml(r.markdown)}</div></div>`).join("") || `<div class="card">No reports yet.</div>`;
  const rev = reviews.map((r) => `<tr><td>${esc(r.ts?.slice(0, 16))}</td><td>${esc(r.ticket_id)}</td><td><pre>${esc(r.errors)}</pre><details><summary>proposal</summary><pre>${esc(r.proposal)}</pre></details></td>
    <td><form method="post" action="${base}/resolve/${r.id}"><button class="sec">Mark handled</button></form></td></tr>`).join("");
  return page(`${code} admin`, `
   <p><a href="/admin/${esc(secret)}">← all branches</a></p>
   <h2>${esc(code)} – ${esc(name)}</h2>
   ${link ? `<div class="card"><b>New coordinator link</b> (old link stops working):<br><a href="${esc(link)}">${esc(link)}</a></div>` : ""}
   <div class="card"><b>Cloud review</b>: table ${esc(review?.form_state ?? "-")}${review?.week_open ? ` · weekly table open since ${esc(review.week_open)}, deadline ${esc(String(review.week_deadline ?? "").slice(0, 16).replace("T", " "))} UTC` : ""}
     ${review?.claim_at ? ` · review session running since ${esc(String(review.claim_at).slice(11, 16))} UTC` : ""}<br>
     <small>Last start: ${review?.last_fire ? `${esc(String(review.last_fire.at).slice(0, 16).replace("T", " "))} UTC · ${review.last_fire.ok ? "OK" : "FAILED"} · ${esc(review.last_fire.info)}` : "none yet"}</small></div>
   <div class="card"><b>Coordinator's page speed</b> (measured on his phone): ${speed ? `average ${esc(speed.avg)} ms per request, last ${esc(speed.last)} ms, best ${esc(speed.min)} / worst ${esc(speed.max)} ms over ${esc(speed.n)} requests · ${esc(String(speed.at).slice(0, 16).replace("T", " "))} UTC
     <br><small>${speed.avg < 500 ? "Good: the network is not the delay." : speed.avg < 1500 ? "OK, some delay from his network." : "Slow: his network adds delay. Try the free 1.1.1.1 app on his phone."}</small>` : "No data yet (he has not opened the page since this was added)."}</div>
   <h3>Reports</h3>${rep}
   <h3>Escalated</h3><div class="card">${escalated.length ? `<table>${escalated.map((e) => `<tr><td>${esc(e.ticket_id)}<br><small>${esc(e.company ?? "")}</small></td><td>${esc(e.next_action ?? "")}<br><small>tries ${esc(e.tries)}</small></td>
     <td><form method="post" action="${base}/unescalate/${encodeURIComponent(String(e.ticket_id))}"><button class="sec">Undo escalation</button></form></td></tr>`).join("")}</table>` : "Nothing escalated."}</div>
   <h3>In progress (said, not yet confirmed)</h3><div class="card">${ws ? `<table>${ws}</table>` : "Nothing in progress."}</div>
   <h3>Needs review (rejected by the validator)</h3><div class="card">${rev ? `<table>${rev}</table>` : "Nothing to review."}</div>
   <h3>People the agent knows</h3><div class="card">${ppl ? `<table>${ppl}</table>` : "No people yet."}
     <form method="post" action="${base}/add-person" class="row" style="margin-top:10px">
       <input name="name" placeholder="Name (e.g. Rocky)" required style="flex:2;padding:10px;border:1px solid #c9d1dc;border-radius:10px">
       <select name="role" style="flex:2;padding:10px;border-radius:10px">${roleOpts}</select>
       <input name="aliases" placeholder="Other spellings, comma separated" style="flex:3;padding:10px;border:1px solid #c9d1dc;border-radius:10px">
       <input name="note" placeholder="Note (optional)" style="flex:3;padding:10px;border:1px solid #c9d1dc;border-radius:10px">
       <button class="ok">Add</button></form></div>
   <h3>Agent playbook (what it has learned about this branch)</h3><div class="card">${notes ? `<table>${notes}</table>` : "Nothing learned yet."}</div>
   <div class="card"><form method="post" action="${base}/new-voice-link"><button class="sec">Create a new coordinator voice link</button></form></div>`);
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${BASE_CSS}${MD_CSS}</style></head><body><header><h1>Service follow-up agent – ${esc(title)}</h1></header><main>${body}</main></body></html>`;
}

/** Small, safe Markdown -> HTML for reports (headings, lists, bold, tables, paragraphs). Escapes first. */
export function mdToHtml(md: string): string {
  const inline = (t: string) => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out: string[] = [];
  let list = false, table: string[][] | null = null;
  const flush = () => {
    if (list) { out.push("</ul>"); list = false; }
    if (table) {
      const [head, ...body] = table;
      out.push(`<table><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</table>`);
      table = null;
    }
  };
  for (const raw of String(md ?? "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (list) { out.push("</ul>"); list = false; }
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      (table ??= []).push(line.trim().slice(1, -1).split("|").map((c) => c.trim()));
      continue;
    }
    if (table) flush();
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
    if (h) { flush(); const n = Math.min(4, h[1].length + 1); out.push(`<h${n}>${inline(h[2])}</h${n}>`); }
    else if (li) { if (!list) { out.push("<ul>"); list = true; } out.push(`<li>${inline(li[1])}</li>`); }
    else if (!line.trim()) flush();
    else { flush(); out.push(`<p>${inline(line)}</p>`); }
  }
  flush();
  return out.join("\n");
}

const MD_CSS = `.md h2,.md h3,.md h4{margin:14px 0 6px}.md table{border-collapse:collapse;width:100%;margin:6px 0}
.md th,.md td{border:1px solid #d7dde6;padding:6px 8px;text-align:left;vertical-align:top}.md li{margin:3px 0}`;

/** Management page: reports the agent has sent, all branches, newest first. Read-only. */
type Weekly = { id: number; week_end: string; created_at: string; note: string; data: any; metrics: any };
export type MgmtBranch = { code: string; name: string; weekly: Weekly[]; daily: { id: number; report_date: string; sent_at: string; markdown: string }[] };

const MG_CSS = `
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:14px/1.5 "Segoe UI",system-ui,-apple-system,Roboto,Arial,sans-serif;background:#eef1f5;color:#1b2430}
.top{background:#13395f;color:#fff}.top .in{max-width:1240px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.top h1{margin:0;font-size:19px;font-weight:600;letter-spacing:.2px;flex:1}
.tb button,.tb a{font:inherit;font-size:13px;background:rgba(255,255,255,.14);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:8px;padding:6px 12px;cursor:pointer;text-decoration:none}
.tb button:hover,.tb a:hover{background:rgba(255,255,255,.24)}
.wrap{max-width:1240px;margin:0 auto;padding:18px 20px 40px}
.panel{background:#fff;border:1px solid #dbe1e9;border-radius:14px;margin:0 0 16px;box-shadow:0 1px 2px rgba(16,24,40,.04)}
.ph{padding:16px 20px;border-bottom:1px solid #e8ecf1;display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
.ph h2{margin:0;font-size:20px;font-weight:650}.ph .sub{color:#5d6878;font-size:13px}
.pb{padding:16px 20px}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.kpi{border:1px solid #e3e8ee;border-radius:12px;padding:12px 14px;min-height:96px;display:flex;flex-direction:column;justify-content:space-between;background:#fbfcfd;border-top:4px solid #9fb3c8}
.kpi .l{font-size:11.5px;text-transform:uppercase;letter-spacing:.6px;color:#5d6878;font-weight:600}
.kpi .v{font-size:28px;font-weight:700;line-height:1.1;margin-top:6px;font-variant-numeric:tabular-nums}
.kpi .s{font-size:12px;color:#5d6878;min-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi.k-red{border-top-color:#d93a3a}.kpi.k-green{border-top-color:#2e9e5b}.kpi.k-blue{border-top-color:#2f6db5}.kpi.k-amber{border-top-color:#f08a24}
.up{color:#c62828;font-weight:600}.down{color:#1f7a3e;font-weight:600}
.bar{display:flex;height:14px;border-radius:7px;overflow:hidden;background:#e9edf2;margin:16px 0 8px}
.bar span{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:12.5px;color:#3d4756}
.dotc{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:0}
.c-green{background:#2e9e5b}.c-yellow{background:#e8c100}.c-orange{background:#f08a24}.c-red{background:#d93a3a}
.note{background:#f6f8fb;border:1px solid #e3e8ee;border-radius:12px;padding:12px 16px;margin-top:16px}
.note h2,.note h3,.note h4{font-size:15px;margin:6px 0}.note ul{margin:6px 0;padding-left:20px}.note p{margin:6px 0}
table{border-collapse:collapse;width:100%;table-layout:fixed}
th,td{padding:9px 10px;text-align:left;vertical-align:top;border-bottom:1px solid #e8ecf1;overflow-wrap:anywhere}
th{font-size:11.5px;text-transform:uppercase;letter-spacing:.5px;color:#5d6878;background:#f6f8fb;font-weight:600;overflow-wrap:normal;word-break:normal;hyphens:none}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}td.c,th.c{text-align:center}
tbody tr:hover td{background:#fafbfd}
.sum td,.sum th{padding:8px 12px}.sum tfoot td{font-weight:700;background:#f6f8fb;border-bottom:0}
.pill{display:inline-block;min-width:28px;padding:1px 8px;border-radius:10px;font-size:12.5px;font-weight:600;text-align:center}
.p-green{background:#e3f4ea;color:#1c6b3d}.p-yellow{background:#fbf3cc;color:#7a6200}.p-orange{background:#fde8d4;color:#8a4a0c}.p-red{background:#fbe1e1;color:#9b2323}.p-zero{color:#b4bcc7}
.st{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:12px;font-size:12.5px;font-weight:600;line-height:1.3}
a.go{display:flex;align-items:center;gap:10px;text-decoration:none;color:inherit}a.go .arr{font-size:12px;color:#1f4e79;opacity:.75}a.go:hover .arr{opacity:1;text-decoration:underline}
.hw{font-size:12.5px;color:#5b6576;font-style:italic;margin-top:4px}.ts div{font-size:12.5px;margin-bottom:3px}.ts b{color:#33415c;font-weight:600;margin-right:3px}
details.sec summary .rs{font-size:14px}
.rs{display:inline-block;padding:3px 9px;border-radius:6px;font-size:12.5px;font-weight:600;background:#eef1f6;color:#33415c;white-space:nowrap}
.rs-closed{background:#e3f4e8;color:#1c6b37}.rs-part{background:#fff1dc;color:#8a5300}.rs-eng{background:#fde8e8;color:#9b1c1c}
.rs-hold,.rs-cust,.rs-quote{background:#ece9fb;color:#4b3a9c}.rs-wip{background:#e6f0fb;color:#1f4e79}.rs-none{background:#f3f4f6;color:#8a93a3;font-weight:500}
.co{font-weight:600}.mut{color:#66717f;font-size:12.5px}.rm{color:#1b2430}.nr{color:#9b2323;font-style:italic}
details.sec{border:1px solid #dbe1e9;border-radius:12px;margin:12px 0;background:#fff;overflow:hidden}
details.sec>summary{list-style:none;cursor:pointer;padding:12px 16px;display:flex;align-items:center;gap:10px;background:#f6f8fb;user-select:none}
details.sec>summary::-webkit-details-marker{display:none}
details.sec>summary:before{content:"";width:8px;height:8px;border-right:2px solid #5d6878;border-bottom:2px solid #5d6878;transform:rotate(-45deg);transition:transform .15s;margin-right:4px}
details.sec[open]>summary:before{transform:rotate(45deg)}
details.sec>summary .t{font-weight:650;font-size:15px;flex:1}
details.sec>summary .cnt{font-size:12.5px;color:#5d6878;margin-right:6px}
details.sec>summary .pills{display:flex;gap:4px}
details.sec .body{padding:0 0 4px}
details.sec .hint{padding:8px 16px 0;margin:0}
.scroll{overflow-x:auto}
@media (max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.hide-s{display:none}}
@media print{body{background:#fff}.tb{display:none}.panel,details.sec{break-inside:auto;box-shadow:none}tr{break-inside:avoid}}`;

const pct = (v: unknown) => v == null ? "–" : `${v}%`;
const ist = (iso: string) => { try { return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }); } catch { return iso; } };
const dmy = (d: string | null | undefined) => { if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return d ?? "–"; const x = new Date(d + "T00:00:00Z"); return x.toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }); };
const dm = (d: string | null | undefined) => { if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return "–"; return new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }); };

/** His answer as one plain category (set by the review from his words), with a colour per kind. */
const RS_CLASS: Record<string, string> = { "Closed": "rs-closed", "Part pending": "rs-part", "Engineer to assign": "rs-eng", "Hold": "rs-hold",
  "Waiting for customer": "rs-cust", "Quotation pending": "rs-quote", "Work in progress": "rs-wip" };
const RS_ORDER = ["Closed", "Work in progress", "Part pending", "Engineer to assign", "Quotation pending", "Waiting for customer", "Hold", "Other", "Not answered"];
function rsLabel(v: string | null | undefined): string {
  return v ? `<span class="rs ${RS_CLASS[v] ?? ""}">${esc(v)}</span>` : `<span class="rs rs-none">Not answered</span>`;
}

function ticketTable(ts: any[], status: string): string {
  const closedGroup = status === "Closed";
  const rows = ts.map((t, i) => {
    const team = [
      t.sheet ? `<div><b>Sheet</b> ${esc(t.sheet)}</div>` : "",
      t.crm_remark ? `<div><b>CRM</b> ${esc(t.crm_remark)}</div>` : "",
      t.pending ? `<div><b>Pending</b> ${esc(t.pending)}</div>` : "",
    ].join("") || `<span class="mut">–</span>`;
    const close = closedGroup
      ? (t.in_crm_open === false ? `<span class="st p-green">Closed in CRM</span>` : `<span class="st p-orange">Close it in CRM</span>`)
      : t.promised_date ? `<div>${esc(dm(t.promised_date))}</div><span class="st p-${esc(t.colour)}">${esc(t.close_note ?? t.why)}</span>`
      : `<span class="st p-zero">No date</span>`;
    return `<tr>
    <td class="n">${i + 1}</td>
    <td><div class="co">${esc(t.company)}</div><div class="mut">${esc(t.machine)}</div><div class="mut">${esc(t.ticket_id)}</div>${t.engineer ? `<div class="mut">Eng: ${esc(t.engineer)}</div>` : ""}</td>
    <td class="n"><b>${t.age_days ?? "–"}</b></td>
    <td>${t.remark ? `<div class="rm">${esc(t.remark)}</div>` : `<div class="nr">No answer from the coordinator</div>`}${t.his_words ? `<div class="hw">His words: “${esc(t.his_words)}”</div>` : ""}${t.machines ? `<div class="mut">Machines: ${esc(t.machines)}</div>` : ""}</td>
    <td class="ts">${team}</td>
    <td>${close}</td>
    <td class="hide-s"><span class="mut">${esc(t.stage)}</span></td></tr>`;
  }).join("");
  return `<div class="scroll"><table>
    <colgroup><col style="width:40px"><col style="width:19%"><col style="width:66px"><col><col style="width:25%"><col style="width:126px"><col class="hide-s" style="width:108px"></colgroup>
    <thead><tr><th class="n">#</th><th>Customer / machine</th><th class="n">Aging (days)</th><th>Coordinator's remark</th><th>What the team says</th><th>${closedGroup ? "CRM" : "Close date"}</th><th class="hide-s">CRM stage</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function section(key: string, title: string, right: string, body: string, open: boolean, id?: string): string {
  return `<details class="sec"${id ? ` id="${esc(id)}"` : ""} data-k="${esc(key)}"${open ? " open" : ""}><summary><span class="t">${title}</span>${right}</summary><div class="body">${body}</div></details>`;
}

/** Older reports were saved before the coordinator-status groups: rebuild the groups from their tickets. */
function groupsOf(w: Weekly): { status: string; tickets: any[] }[] {
  if (Array.isArray(w.data?.groups)) return w.data.groups;
  const all: any[] = [...(w.data?.stages ?? []).flatMap((g: any) => g.tickets ?? []), ...(w.data?.mismatch ?? [])];
  return RS_ORDER.map((st) => ({ status: st, tickets: all.filter((t) => (t.remark_status ?? "Not answered") === st)
    .sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1)) })).filter((g) => g.tickets.length);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export function weeklyReportHtml(b: { code: string; name: string }, w: Weekly, _prev: Weekly | null): string {
  const m = w.metrics ?? {}, k = `${b.code}-${w.id}`;
  const groups = groupsOf(w);
  const rs = m.by_rs ?? {};
  const total = groups.reduce((a, g) => a + g.tickets.length, 0);
  const sumRows = groups.map((g) => {
    const r = rs[g.status] ?? {}, gid = `g-${k}-${slug(g.status)}`;
    return `<tr><td><a class="go" href="#${gid}" data-open="${gid}">${rsLabel(g.status === "Not answered" ? null : g.status)}<span class="arr">Show tickets ›</span></a></td>
      <td class="n"><b>${g.tickets.length}</b></td>
      <td class="n">${g.status === "Closed" ? "–" : (r.closing7 ?? 0)}</td>
      <td class="n">${r.promises_due ? `${r.promises_kept} of ${r.promises_due}` : "–"}</td>
      <td class="n">${g.status === "Not answered" ? "–" : pct(g.tickets.length ? Math.round(((r.confirmed ?? 0) / g.tickets.length) * 100) : null)}</td>
      <td class="n">${g.tickets[0]?.age_days ?? "–"}</td></tr>`;
  }).join("");
  const summary = `<div class="scroll"><table class="sum"><colgroup><col><col style="width:90px"><col style="width:120px"><col style="width:120px"><col style="width:120px"><col style="width:110px"></colgroup>
    <thead><tr><th>Coordinator status (click to see the tickets)</th><th class="n">Tickets</th><th class="n">Closing in 7 days</th><th class="n">Promises kept</th><th class="n">Confirmed remark</th><th class="n">Oldest (days)</th></tr></thead>
    <tbody>${sumRows}</tbody>
    <tfoot><tr><td>All tickets</td><td class="n">${total}</td><td class="n">${m.rs_closing7 ?? "–"}</td><td class="n">${m.rs_promises_due ? `${m.rs_promises_kept} of ${m.rs_promises_due}` : "–"}</td><td class="n">${pct(m.rs_confirmed_pct)}</td><td class="n"></td></tr></tfoot></table></div>`;
  const secs = groups.map((g) => {
    const gid = `g-${k}-${slug(g.status)}`;
    return section(`${k}-g-${slug(g.status)}`, `${rsLabel(g.status === "Not answered" ? null : g.status)}`,
      `<span class="cnt">${g.tickets.length} ticket${g.tickets.length === 1 ? "" : "s"} · oldest first</span>`, ticketTable(g.tickets, g.status), false, gid);
  }).join("");
  return `<section class="panel">
    <div class="ph"><h2>${esc(b.name)} <span class="mut">(${esc(b.code)})</span></h2><span class="sub">Week ending ${esc(dmy(w.week_end))} · sent ${esc(ist(w.created_at))}</span></div>
    <div class="pb">
      ${section(`${k}-rs`, "Tickets by coordinator status", `<span class="cnt">${total} tickets · from his answers</span>`, summary, true)}
      ${secs}
    </div></section>`;
}

function trendHtml(weeks: Weekly[], linkBase: string): string {
  if (!weeks.length) return `<p class="mut hint">The trend starts after the first weekly report.</p>`;
  const rows = weeks.slice(0, 12).map((w) => {
    const m = w.metrics ?? {}, c = m.coordinator ?? {};
    const has = m.rs_total != null;
    return `<tr><td><a href="${linkBase}/${w.id}">${esc(dmy(w.week_end))}</a></td>
      <td class="n">${has ? m.rs_total : "–"}</td><td class="n">${has ? m.rs_closed : "–"}</td><td class="n">${has ? m.rs_open : "–"}</td>
      <td class="n">${has ? m.rs_closing7 : "–"}</td><td class="n">${m.rs_promises_due ? `${m.rs_promises_kept} of ${m.rs_promises_due}` : "–"}</td>
      <td class="n">${pct(m.rs_confirmed_pct)}</td><td class="n">${c.answered ?? 0} / ${(c.asked ?? 0) + (c.follow_ups ?? 0)}</td></tr>`;
  }).join("");
  return `<div class="scroll"><table style="min-width:760px"><colgroup><col style="width:130px"><col><col><col><col><col><col><col style="width:120px"></colgroup>
    <thead><tr><th>Week ending</th><th class="n">Tickets</th><th class="n">Closed (he says)</th><th class="n">Still open</th><th class="n">Closing in 7 days</th><th class="n">Promises kept</th><th class="n">Confirmed remarks</th><th class="n">Rows answered</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function mgDoc(title: string, body: string, back?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${MG_CSS}</style></head><body>
<div class="top"><div class="in"><h1>Service Desk · ${esc(title)}</h1><div class="tb">${back ? `<a href="${back}">← All reports</a> ` : ""}<button data-a="open">Expand all</button> <button data-a="close">Collapse all</button> <button data-a="print">Print</button></div></div></div>
<div class="wrap">${body}</div>
<script>
(function(){var K='sfa-mg-';
document.querySelectorAll('details.sec[data-k]').forEach(function(d){var v=localStorage.getItem(K+d.dataset.k);if(v!==null)d.open=v==='1';
  d.addEventListener('toggle',function(){localStorage.setItem(K+d.dataset.k,d.open?'1':'0');});});
if(location.hash){var h=document.getElementById(location.hash.slice(1));if(h&&h.tagName==='DETAILS'){h.open=true;h.scrollIntoView();}}
document.querySelectorAll('a[data-open]').forEach(function(a){a.onclick=function(e){var d=document.getElementById(a.dataset.open);if(!d)return;e.preventDefault();d.open=true;d.scrollIntoView({behavior:'smooth',block:'start'});};});
document.querySelectorAll('.tb button').forEach(function(b){b.onclick=function(){var a=b.dataset.a;if(a==='print'){window.print();return;}
  document.querySelectorAll('details.sec').forEach(function(d){d.open=a==='open';});};});})();
</script></body></html>`;
}

/** Management link: latest weekly report per branch, the week-by-week trend, every past week, and daily notes. */
export function managementPage(branches: MgmtBranch[], base: string): string {
  // branches with a weekly report first; a branch without one is a single short line, not empty panels
  const sorted = [...branches].sort((x, y) => Number(!x.weekly.length) - Number(!y.weekly.length));
  const body = sorted.map((b) => {
    if (!b.weekly.length && !b.daily.length)
      return `<section class="panel"><div class="ph"><h2>${esc(b.name)} <span class="mut">(${esc(b.code)})</span></h2><span class="sub">No weekly report yet</span></div></section>`;
    const latest = b.weekly[0];
    const daily = b.daily.slice(0, 7).map((r) => section(`${b.code}-d-${r.id}`, `${esc(dmy(r.report_date))}`, `<span class="cnt">sent ${esc(ist(r.sent_at))}</span>`,
      `<div class="pb note" style="margin:12px">${mdToHtml(r.markdown)}</div>`, false)).join("");
    return `${latest ? weeklyReportHtml(b, latest, b.weekly[1] ?? null) : `<section class="panel"><div class="ph"><h2>${esc(b.name)} <span class="mut">(${esc(b.code)})</span></h2><span class="sub">No weekly report yet</span></div></section>`}
      <section class="panel"><div class="pb">
        ${section(`${b.code}-trend`, `${esc(b.name)}: week by week (by coordinator status)`, `<span class="cnt">${b.weekly.length} week${b.weekly.length === 1 ? "" : "s"} · click a week to open it</span>`, trendHtml(b.weekly, `${base}/${b.code}`), true)}
        ${daily ? section(`${b.code}-daily`, `${esc(b.name)}: daily notes`, `<span class="cnt">last ${Math.min(7, b.daily.length)}</span>`, `<div style="padding:0 12px">${daily}</div>`, false) : ""}
      </div></section>`;
  }).join("");
  return mgDoc("Weekly service report", body || `<section class="panel"><div class="pb">No branches.</div></section>`);
}

/** One past week, exactly as it was sent. */
export function managementWeekPage(b: { code: string; name: string }, w: Weekly, prev: Weekly | null, back: string): string {
  return mgDoc(`${b.name} · week ending ${dmy(w.week_end)}`, weeklyReportHtml(b, w, prev), back);
}

/** Coordinator answer table: one row per machine, answer all, submit once; follow-up rows appear after the review. */
export function formPage(branch: string, branchName: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(branchName)} – Service follow-up</title>
<style>
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f3f5f8;color:#1d2433}
header{background:#1f4e79;color:#fff;padding:10px 16px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
header h1{margin:0;font-size:17px}.st{font-size:12px;display:flex;align-items:center;gap:6px;opacity:.95}
.dot{width:9px;height:9px;border-radius:50%;background:#9aa5b1}.dot.on{background:#4ade80}
main{padding:12px 16px 90px;max-width:1500px;margin:0 auto}
#banner{border-radius:10px;padding:10px 14px;margin-bottom:12px;font-weight:600;background:#e8eef6;color:#1f4e79}
#banner.rev{background:#fff7e0;color:#7a5a00}#banner.ok{background:#e6f6ea;color:#1f7a3e}#banner.off{background:#f1f1f1;color:#5b6576}
.spin{display:inline-block;width:12px;height:12px;border:2px solid #c9a227;border-top-color:transparent;border-radius:50%;animation:s 1s linear infinite;margin-right:6px;vertical-align:-1px}
@keyframes s{to{transform:rotate(360deg)}}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #d7dde6;font-size:13.5px}
th{background:#eef2f7;text-align:left;padding:8px;border:1px solid #d7dde6;position:sticky;top:0;z-index:1}
td{padding:8px;border:1px solid #e1e6ee;vertical-align:top}
tr.fu td{background:#fffaf0}tr.done td{background:#fafbfc;color:#5b6576}
.co{font-weight:600}.sm{font-size:12px;color:#5b6576}.tag{display:inline-block;font-size:11px;font-weight:700;color:#9a5b00;background:#ffe9c2;border-radius:6px;padding:1px 6px;margin-bottom:4px}
.kv b{color:#1d2433;font-weight:600}
td.ans{width:30%}textarea{width:100%;min-height:64px;font:inherit;padding:7px;border:1px solid #c9d1dc;border-radius:8px;resize:vertical}
textarea:focus{outline:2px solid #9cc3ea;border-color:#1f4e79}
.mic{border:0;background:#e4e9f0;border-radius:8px;padding:4px 9px;cursor:pointer;font-size:13px;margin-top:4px}.mic.on{background:#c62828;color:#fff}
.given{white-space:pre-wrap;background:#f5f7fa;border-radius:8px;padding:6px 8px}
.s-open{color:#1f4e79;font-weight:600}.ok1{font-size:13px;font-weight:600;color:#1f7a3e;margin-right:6px;cursor:pointer}.s-sub{color:#7a5a00;font-weight:600}.s-ok{color:#1f7a3e;font-weight:600}
#bar{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #d7dde6;padding:10px 16px;display:flex;gap:12px;align-items:center;justify-content:flex-end}
#bar span{color:#5b6576}#submit{background:#1f7a3e;color:#fff;border:0;border-radius:10px;padding:11px 22px;font:inherit;font-weight:700;cursor:pointer}
#submit:disabled{background:#9aa5b1;cursor:default}
.box{background:#fff;border:1px solid #d7dde6;border-radius:10px;padding:10px 12px;margin-top:16px}
.msg{font-size:13px;margin:3px 0}.msg .who{font-weight:600}.row{display:flex;gap:8px;margin-top:6px}.row input{flex:1;padding:8px;border:1px solid #c9d1dc;border-radius:8px;font:inherit}
.row button{border:0;background:#1f4e79;color:#fff;border-radius:8px;padding:8px 14px;cursor:pointer;font:inherit}
@media (max-width:760px){thead{display:none}table,tbody,tr,td{display:block;width:100%}tr{border-bottom:6px solid #f3f5f8}td{border:0;border-bottom:1px solid #eef1f5}td.ans{width:100%}}
</style></head><body>
<header><h1>${esc(branchName)} · Service follow-up</h1><div class="st"><span class="dot" id="dot"></span><span id="stx">Connecting…</span></div></header>
<main>
<div id="banner">Loading…</div>
<table><thead><tr><th>#</th><th>Customer / machine</th><th>What we know</th><th>Question</th><th>Your answer</th><th>Status</th></tr></thead><tbody id="tb"></tbody></table>
<div class="box"><b>Message to the assistant</b> <span class="sm">(optional, for anything that does not fit a row; read at the next review)</span>
<div id="msgs"></div><div class="row"><input id="mtxt" placeholder="Type a message"><button id="msend">Send</button></div></div>
</main>
<div id="bar"><span id="cnt"></span><button id="submit" disabled>Submit answers</button></div>
<script>
var BR=${JSON.stringify(branch)};
var base=location.pathname;if(base.slice(-1)==='/')base=base.slice(0,-1);var API=base+'/api';
var tb=document.getElementById('tb'),banner=document.getElementById('banner'),sub=document.getElementById('submit'),cnt=document.getElementById('cnt');
var sig='',view=null,lastRtt=0,timer=null,tick=null,stateT0=0,busy=false,rec=null,chunks=[];
function e(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function hhmm(iso){try{return new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}catch(x){return '';}}
function key(id){return 'sfa-'+BR+'-'+id;}
function mmss(s){s=Math.max(0,s|0);return Math.floor(s/60)+':'+('0'+(s%60)).slice(-2);}
function status(r){
  if(r.status==='open')return '<span class="s-open">To answer</span>';
  if(!r.processed)return '<span class="s-sub">Submitted ✓</span>';
  return r.last_verdict==='clear'?'<span class="s-ok">Clear ✓</span>':'<span class="s-ok">Reviewed ✓</span>';
}
function render(v){
  var s=v.rows.map(function(r){return r.question_id+r.status+(r.processed||0);}).join('|');
  if(s===sig)return;sig=s;
  var n=0;
  tb.innerHTML=v.rows.map(function(r){
    n++;var open=r.status==='open';
    var know='<div class="kv"><b>'+e(r.stage||'')+'</b>'+(r.age_days!=null?' · '+e(r.age_days)+' days':'')+'</div>'+
      (r.daily_status||r.daily_remark?'<div class="kv">Daily: '+e(r.daily_status||'')+(r.daily_remark?' – '+e(r.daily_remark):'')+'</div>':'')+
      (r.crm_remark?'<div class="kv">CRM: '+e(r.crm_remark)+'</div>':'')+
      (r.evidence?'<div class="sm">'+e(r.evidence)+'</div>':'');
    var draft=localStorage.getItem(key(r.question_id)),pre=r.prefill||'';
    var ans=open?(pre?'<div class="sm">Suggested from the sheet – tick if correct, or change it:</div>':'')+
      '<textarea data-q="'+r.question_id+'" data-pre="'+e(pre)+'" placeholder="Write the answer (what is pending, who, by when)">'+e(draft!=null?draft:pre)+'</textarea>'+
      (pre?'<label class="ok1"><input type="checkbox" data-ok="'+r.question_id+'"'+(localStorage.getItem(key(r.question_id)+'-ok')?' checked':'')+'> Correct</label> ':'')+
      '<button class="mic" data-m="'+r.question_id+'">🎤 Speak</button>'
      :'<div class="given">'+e(r.answer||'')+'</div>';
    return '<tr class="'+(r.follow_up?'fu ':'')+(open?'':'done')+'"><td>'+n+'</td><td><div class="co">'+e(r.company||'')+'</div><div>'+e(r.machine||'')+'</div><div class="sm">'+e(r.ticket_id)+'</div></td>'+
      '<td>'+know+'</td><td>'+(r.follow_up?'<span class="tag">Follow-up</span><br>':'')+e(r.question)+'</td><td class="ans">'+ans+'</td><td>'+status(r)+'</td></tr>';
  }).join('')||'<tr><td colspan="6" class="sm">No questions right now.</td></tr>';
  count();
}
// a row goes in when he wrote something of his own, or ticked a suggested remark as correct
function rowItem(x){
  var v=x.value.trim(),pre=(x.getAttribute('data-pre')||'').trim(),q=x.getAttribute('data-q');
  var ok=tb.querySelector('input[data-ok="'+q+'"]');
  if(!v)return null;
  if(pre&&v===pre)return ok&&ok.checked?{question_id:+q,text:v,via:'confirm',raw:null}:null;
  return {question_id:+q,text:v,via:x.getAttribute('data-via')||'typed',raw:x.getAttribute('data-raw')||null};
}
function count(){
  var t=tb.querySelectorAll('textarea'),f=0;t.forEach(function(x){if(rowItem(x))f++;});
  cnt.textContent=t.length?(f+' of '+t.length+' answered'):'';sub.disabled=busy||f===0;sub.textContent=f?('Submit '+f+' answer'+(f>1?'s':'')):'Submit answers';
}
tb.addEventListener('input',function(ev){var q=ev.target.getAttribute('data-q');if(q){localStorage.setItem(key(q),ev.target.value);count();}});
tb.addEventListener('change',function(ev){var q=ev.target.getAttribute&&ev.target.getAttribute('data-ok');if(q){if(ev.target.checked)localStorage.setItem(key(q)+'-ok','1');else localStorage.removeItem(key(q)+'-ok');count();}});
function setBanner(v){
  clearInterval(tick);tick=null;
  var st=v.form_state;banner.className='';
  if(st==='reviewing'){
    banner.className='rev';stateT0=Date.now()-(v.form_state_seconds||0)*1000;
    var d=function(){banner.innerHTML='<span class="spin"></span>Assistant is reviewing your answers… '+mmss((Date.now()-stateT0)/1000)+' <span class="sm">(usually within 2 minutes)</span>';};
    d();tick=setInterval(d,1000);
  }else if(st==='finalizing'){
    banner.className='rev';stateT0=Date.now()-(v.form_state_seconds||0)*1000;
    var f2=function(){banner.innerHTML='<span class="spin"></span>Preparing the management report… '+mmss((Date.now()-stateT0)/1000)+' <span class="sm">(about 1-2 minutes)</span>';};
    f2();tick=setInterval(f2,1000);
  }else if(st==='queued'){
    banner.className='rev';stateT0=Date.now()-(v.form_state_seconds||0)*1000;
    var q2=function(){banner.innerHTML='<span class="spin"></span>Answers saved. Starting the assistant… '+mmss((Date.now()-stateT0)/1000)+' <span class="sm">(the review follows right after)</span>';};
    q2();tick=setInterval(q2,1000);
  }else if(st==='ready'&&v.open_rows){banner.className='ok';banner.textContent='Review done'+(v.review_note?': '+v.review_note:'')+'. Please answer the follow-up rows below.';}
  else if(v.weekly_table_open&&v.window_closed){banner.className='off';banner.textContent='Questions closed on '+v.closes_label+'. The report is being prepared for management. Next round: '+v.next_round_label+'.';}
  else if(!v.weekly_table_open&&!v.open_rows){banner.className=st==='done'?'ok':'off';banner.textContent=(st==='done'&&v.review_note?v.review_note+' ':'')+'Questions are closed for this week. Next round: '+v.next_round_label+'.';}
  else if(st==='done'||(st==='ready'&&!v.open_rows)){banner.className='ok';banner.textContent='All done for today. Thank you!'+(v.review_note?' '+v.review_note:'');}
  else if(st==='waiting'){banner.className='off';banner.textContent='Answers saved. The assistant will review them shortly.';}
  else if(v.weekly_table_open)banner.textContent='Answer the rows and press Submit (you can do it in parts; the assistant reviews each submit). Open until '+v.closes_label+'. The report goes to management on its own once every row is answered and reviewed.';
  else banner.textContent=v.open_rows?'Answer the rows below and press Submit. You can submit some rows now and the rest later; the assistant reviews each submit.':'No questions right now.';
}
function renderMsgs(m){
  var today=new Date().toDateString();
  document.getElementById('msgs').innerHTML=(m||[]).filter(function(x){return new Date(x.ts).toDateString()===today;}).slice(-8).map(function(x){
    return '<div class="msg"><span class="who">'+(x.role==='agent'?'Assistant':'You')+'</span> <span class="sm">'+hhmm(x.ts)+'</span>: '+e(x.text)+'</div>';}).join('');
}
async function load(){
  try{
    var t0=performance.now();
    var r=await fetch(API+'/form'+(lastRtt?'?rtt='+lastRtt:''),{cache:'no-store'});var v=await r.json();
    lastRtt=Math.round(performance.now()-t0);view=v;
    var busyA=v.form_state==='reviewing'||v.form_state==='queued';
    document.getElementById('dot').className='dot'+(v.online||busyA?' on':'');
    document.getElementById('stx').textContent=v.form_state==='reviewing'?'Assistant reviewing':v.form_state==='queued'?'Starting assistant':v.online?('Assistant online'+(v.live_until?' · until '+hhmm(v.live_until):'')):'Ready';
    render(v);setBanner(v);renderMsgs(v.messages);
    var shut=!!(v.weekly_table_open&&v.window_closed);
    if(shut){tb.querySelectorAll('textarea,input,button').forEach(function(x){x.disabled=true;});sub.style.display='none';cnt.textContent='';}else sub.style.display='';
  }catch(x){document.getElementById('stx').textContent='No connection, retrying…';}
  clearTimeout(timer);timer=setTimeout(load,document.hidden?20000:(view&&(view.form_state==='reviewing'||view.form_state==='queued'||view.form_state==='finalizing')?2000:6000));
}
document.addEventListener('visibilitychange',function(){if(!document.hidden)load();});
sub.onclick=async function(){
  var items=[];tb.querySelectorAll('textarea').forEach(function(x){var it=rowItem(x);if(it)items.push(it);});
  if(!items.length)return;busy=true;count();sub.textContent='Submitting…';
  try{
    var r=await fetch(API+'/form',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:items})});var j=await r.json();
    if(!j.ok){alert('Not submitted: '+(j.error||'error'));}
    else items.forEach(function(i){localStorage.removeItem(key(i.question_id));localStorage.removeItem(key(i.question_id)+'-ok');});
  }catch(x){alert('No connection. Your answers are kept, try again.');}
  busy=false;sig='';load();
};
document.getElementById('msend').onclick=async function(){
  var i=document.getElementById('mtxt'),t=i.value.trim();if(!t)return;
  var r=await fetch(API+'/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:t,via:'typed'})});
  if((await r.json()).ok){i.value='';load();}
};
tb.addEventListener('click',async function(ev){
  var q=ev.target.getAttribute&&ev.target.getAttribute('data-m');if(!q)return;var btn=ev.target;
  if(rec&&rec.state==='recording'){rec.stop();return;}
  try{
    var stream=await navigator.mediaDevices.getUserMedia({audio:true});chunks=[];rec=new MediaRecorder(stream);
    rec.ondataavailable=function(x){chunks.push(x.data);};
    rec.onstop=async function(){
      stream.getTracks().forEach(function(t){t.stop();});btn.className='mic';btn.textContent='Converting…';
      var blob=new Blob(chunks,{type:rec.mimeType||'audio/webm'});
      try{var r=await fetch(API+'/transcribe',{method:'POST',headers:{'Content-Type':blob.type},body:blob});var j=await r.json();
        var ta=tb.querySelector('textarea[data-q="'+q+'"]');
        if(j.text&&ta){ta.value=(ta.value?ta.value+' ':'')+j.text;ta.setAttribute('data-via','voice');ta.setAttribute('data-raw',((ta.getAttribute('data-raw')||'')+' '+j.text).trim());localStorage.setItem(key(q),ta.value);count();}
        else alert('Could not convert ('+(j.error||'error')+'). You can type instead.');
      }catch(x){alert('Could not convert. You can type instead.');}
      btn.textContent='🎤 Speak';
    };
    rec.start();btn.className='mic on';btn.textContent='⏹ Stop';
  }catch(x){alert('Microphone not available. You can type instead.');}
});
load();
</script></body></html>`;
}
