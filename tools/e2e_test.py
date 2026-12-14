"""End-to-end test against a running Worker (local `wrangler dev` or deployed).
Usage: python3 e2e_test.py BASE_URL MCP_SECRET ADMIN_SECRET CHECKS_JSON [MGMT_SECRET] [FAKE_ROUTINE_PORT]
With FAKE_ROUTINE_PORT the test plays the claude.ai scheduled-task endpoint: start the Worker with
--test-scheduled --var ROUTINE_FIRE_URL:http://127.0.0.1:<port>/fire ROUTINE_TOKEN:e2e-token"""
import json, sys, re, urllib.request

BASE, MCP, ADMIN, CHECKS = sys.argv[1:5]
MGMT = sys.argv[5] if len(sys.argv) > 5 else None
FAKE = int(sys.argv[6]) if len(sys.argv) > 6 else None
fires = []
if FAKE:
    import http.server, threading as _th
    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
            fires.append({"auth": self.headers.get("authorization"), "text": json.loads(body).get("text", "")})
            out = json.dumps({"type": "routine_fire", "claude_code_session_id": "session_e2e", "claude_code_session_url": "https://claude.ai/code/session_e2e"}).encode()
            self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(out)
        def log_message(self, *a): pass
    _srv = http.server.ThreadingHTTPServer(("127.0.0.1", FAKE), _H)
    _th.Thread(target=_srv.serve_forever, daemon=True).start()
_id = 0

def http(method, path, body=None, ctype="application/json", raw=False):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": ctype})
    try:
        with urllib.request.urlopen(req) as r: txt = r.read().decode()
    except urllib.error.HTTPError as e: txt = e.read().decode()
    return txt if raw else json.loads(txt)

def http_status(path):
    try:
        with urllib.request.urlopen(urllib.request.Request(BASE + path)) as r: return r.status
    except urllib.error.HTTPError as e: return e.code

def rpc(method, params=None):
    global _id; _id += 1
    return http("POST", f"/mcp/{MCP}", {"jsonrpc": "2.0", "id": _id, "method": method, "params": params or {}})

def tool(tool_name, /, **args):
    r = rpc("tools/call", {"name": tool_name, "arguments": args})["result"]
    txt = r["content"][0]["text"]
    return ("ERROR", txt) if r.get("isError") else json.loads(txt)

def check(label, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + label + (f"  -> {extra}" if extra and not cond else ""))
    if not cond: check.failed += 1
check.failed = 0

init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}})
check("initialize", init["result"]["serverInfo"]["name"] == "service-memory")
tools = [t["name"] for t in rpc("tools/list")["result"]["tools"]]
check("tools/list has 28 tools", len(tools) == 28, tools)
gi = tool("get_instructions", branch="DEL")
check("cloud sessions get the skill and the check script from the server", "Saturday 09:30 to Tuesday 19:00" in gi["skill_md"] and "def main" in gi["run_checks_py"], list(gi))
check("wrong MCP secret is 404", "Not found" in http("POST", "/mcp/wrong", {"jsonrpc":"2.0","id":1,"method":"ping"}, raw=True))

info = tool("get_branch_info", branch="DEL")
check("get_branch_info DEL", info.get("code") == "DEL" and info["daily_question_cap"] == 15, info)
check("unknown branch refused", tool("get_memory", branch="BLR")[0] == "ERROR")

checks = json.load(open(CHECKS))
s = tool("sync_tickets", branch="DEL", mode="weekly", source=checks["source"], tickets=checks["tickets"])
check(f"weekly sync inserted {len(checks['tickets'])}", s["inserted"] == len(checks["tickets"]) and not s["rejected"], s)
bad = tool("sync_tickets", branch="DEL", mode="daily", source="x", tickets=[{"ticket_id": "TKT-1"}, {"ticket_id": "2026-Dec-TKT-99999", "branch_hint": "BLR"}])
check("sync rejects bad id and other-branch row", len(bad["rejected"]) == 2, bad)

mem = tool("get_memory", branch="DEL")
check("memory has all tickets", mem["active"] == len(checks["tickets"]), mem["active"])

T1, T2, T3 = "2026-Dec-TKT-90001", "2026-Dec-TKT-90003", "2026-Dec-TKT-90004"
q = tool("ask_questions", branch="DEL", questions=[
    {"ticket_id": T1, "question": "Daily says machine running ok, but CRM asks for the mechanical team to check the motor. Was it checked? Can it close?", "kind": "new"},
    {"ticket_id": T2, "question": "Daily says problem in control box, CRM says found working fine. Which is right and what is pending?", "kind": "new"},
    {"ticket_id": T3, "question": "Part Pending for 293 days. What part, who is getting it, and by when? Also see 2026-Dec-TKT-90001", "kind": "new"},
    {"ticket_id": "2026-Jan-TKT-11111", "question": "This ticket is not in Northtown memory at all, what is it?"}])
check("ask_questions accepts 2, rejects cross-ticket mention and unknown ticket", q["accepted"] == 2 and len(q["rejected"]) == 2, q)

# coordinator link
html = http("POST", f"/admin/{ADMIN}/DEL/new-voice-link", b"", raw=True)
m = re.search(r'href="(http[^"]+/v/DEL/[^"]+)"', html)
check("admin creates voice link", bool(m))
vpath = urllib.parse.urlsplit(m.group(1)).path if m else ""
check("answer table is the main page", "Submit answers" in http("GET", vpath, raw=True))
check("old chat page still loads", "service desk" in http("GET", vpath + "/chat", raw=True))
check("bad voice token refused", "not valid" in http("GET", "/v/DEL/badtoken", raw=True))
qs = http("GET", vpath + "/api/questions")
check("voice page lists 2 open questions", len(qs) == 2, qs)
qid1 = next(x["id"] for x in qs if x["ticket_id"] == T1)
qid2 = next(x["id"] for x in qs if x["ticket_id"] == T2)
a1 = http("POST", vpath + "/api/answer", {"question_id": qid1, "final_text": "Haan motor check kiya, motor ka part chahiye, Ravi sir Monday 14 tak denge", "raw_transcript": "haan motor check kiya motor ka part chahiye ravi sir monday 14 tak denge", "kind": "answer"})
a2 = http("POST", vpath + "/api/answer", {"question_id": qid2, "final_text": "Working hai", "kind": "answer"})
check("answers saved", a1.get("ok") and a2.get("ok"), (a1, a2))
check("double answer refused", not http("POST", vpath + "/api/answer", {"question_id": qid1, "final_text": "again", "kind": "answer"}).get("ok"))

pa = tool("get_pending_answers", branch="DEL")
check("2 pending answers", len(pa["answers"]) == 2, pa)
aid1 = next(x["answer_id"] for x in pa["answers"] if x["ticket_id"] == T1)
aid2 = next(x["answer_id"] for x in pa["answers"] if x["ticket_id"] == T2)

halluc = tool("propose_update", branch="DEL", ticket_id=T1, answer_id=aid1, verdict="clear", status="Part Pending",
              owner="Spares", owner_name="Rahul", pending_item="motor part", promised_date="2026-12-14",
              quote="Rahul will bring it Friday", summary="Motor part from Rahul by 14-Dec.", next_action="Ask 14-Dec")
check("hallucinated quote rejected", halluc.get("saved") is False, halluc)
swap = tool("propose_update", branch="DEL", ticket_id=T2, answer_id=aid1, verdict="clear", status="Part Pending",
            quote="motor ka part chahiye", summary="x", next_action="y")
check("answer used on wrong ticket rejected", swap.get("saved") is False, swap)
good = tool("propose_update", branch="DEL", ticket_id=T1, answer_id=aid1, verdict="clear", status="Part Pending",
            owner="Spares", owner_name="Ravi", pending_item="motor part", promised_date="2026-12-14",
            quote="motor ka part chahiye, Ravi sir Monday 14 tak denge",
            summary="Motor checked. Motor part needed from spares (Ravi), promised Mon 14-Dec.",
            next_action="Ask on 14-Dec whether the part arrived", next_follow_up="2026-12-14")
check("good proposal saved, tries reset", good.get("saved") is True and good["tries"] == 0, good)
vague = tool("propose_update", branch="DEL", ticket_id=T2, answer_id=aid2, verdict="vague",
             summary="Coordinator only said 'working'; daily vs CRM conflict on the control box still open.",
             next_action="Ask again which is right and what is pending")
check("vague saved, tries=1", vague.get("saved") is True and vague["tries"] == 1, vague)
vague2 = tool("propose_update", branch="DEL", ticket_id=T2, verdict="no_answer", summary="Still no clear answer.", next_action="Ask again")
check("a second miss on the same day does not add a try", vague2.get("saved") is True and vague2["tries"] == 1, vague2)

p_bad = tool("save_person", branch="DEL", name="Rahul", role="Spares", answer_id=aid1, quote="Rahul will bring it Friday")
check("person with invented quote rejected", p_bad.get("saved") is False, p_bad)
p_noname = tool("save_person", branch="DEL", name="Rahul", role="Spares", answer_id=aid1, quote="motor ka part chahiye")
check("person whose name is not in the quote rejected", p_noname.get("saved") is False, p_noname)
p_ok = tool("save_person", branch="DEL", name="Ravi", role="Spares", aliases=["रवि"], note="gives motor parts", answer_id=aid1, quote="Ravi sir Monday 14")
check("person saved from a real quote", p_ok.get("saved") is True, p_ok)
ppl = tool("get_people", branch="DEL")
check("get_people lists Ravi and the engineer registry", any(x["name"] == "Ravi" for x in ppl["people"]) and "engineer one" in ppl["known_engineers"], ppl)
n_bad = tool("save_playbook_note", branch="DEL", category="pattern", note=f"Ticket {T1} always waits for spares every time.")
check("playbook note with a ticket id rejected", n_bad.get("saved") is False, n_bad)
n_ok = tool("save_playbook_note", branch="DEL", category="phrase_meaning", note="When the coordinator says 'dekh rahe hain' nobody has been assigned yet.")
check("playbook note saved", n_ok.get("saved") is True, n_ok)
n_up = tool("save_playbook_note", branch="DEL", category="phrase_meaning", note="'Dekh rahe hain' usually means no owner yet; ask who is looking.", replaces_id=n_ok["id"])
pb = tool("get_playbook", branch="DEL")["notes"]
check("playbook note replaced, not duplicated", n_up.get("replaced") is True and len(pb) == 1 and "ask who" in pb[0]["note"], pb)
info2 = tool("get_branch_info", branch="DEL")
check("branch info shows today's counters", info2["stats"]["playbook_notes"] == 1 and info2["stats"]["people"] == 1 and info2["stats"]["questions_asked_today"] == 2, info2["stats"])
adm = http("GET", f"/admin/{ADMIN}/DEL", raw=True)
check("admin shows people and playbook", "Ravi" in adm and "ask who is looking" in adm)
http("POST", f"/admin/{ADMIN}/DEL/add-person", b"name=Alex&role=Customer+contact&aliases=%E0%A4%85%E0%A4%B2%E0%A5%87%E0%A4%95%E0%A5%8D%E0%A4%B8&note=", ctype="application/x-www-form-urlencoded", raw=True)
check("admin can add a person without a quote", any(x["name"] == "Alex" for x in tool("get_people", branch="DEL")["people"]))
pid = next(x["id"] for x in tool("get_people", branch="DEL")["people"] if x["name"] == "Alex")
http("POST", f"/admin/{ADMIN}/DEL/delete-person/{pid}", b"", raw=True)
check("admin can remove a person", not any(x["name"] == "Alex" for x in tool("get_people", branch="DEL")["people"]))
http("POST", f"/admin/{ADMIN}/DEL/delete-note/{n_ok['id']}", b"", raw=True)
check("admin can remove a playbook note", tool("get_playbook", branch="DEL")["notes"] == [])

# ---- live hour: Claude session behind the coordinator's chat page ----
import time
check("chat page offline before the live hour", http("GET", vpath + "/api/chat?after=0")["online"] is False)
early = http("POST", vpath + "/api/chat", {"text": "Sir, Kiran wali machine ka update dena hai", "via": "typed"})
st = tool("chat_start", branch="DEL", minutes=60, greeting="Namaste! Aaj 1 ticket pe baat karni hai.")
check("chat_start goes online and hands over messages left while offline", st["online"] is True and any(m["id"] == early["id"] for m in st["unread_from_coordinator"]), st)
early_rep = tool("save_report", branch="DEL", markdown="# too early")
check("report refused while the live chat is still on", early_rep.get("ok") is False and any("chat_end" in g for g in early_rep.get("gaps", [])), early_rep)
page = http("GET", vpath + "/api/chat?after=0")
check("coordinator page shows online and the greeting", page["online"] is True and any(m["role"] == "agent" and "Namaste" in m["text"] for m in page["messages"]), page)
lq = tool("ask_questions", branch="DEL", questions=[{"ticket_id": T3, "question": "Part Pending for a long time. What part, who is getting it, and by when?", "kind": "new"}])
lqid = lq["question_ids"][0]
sent = tool("chat_send", branch="DEL", text="Part kaunsa pending hai, kiske paas hai, kab tak aayega?", ticket_id=T3)
check("chat_send posts on his page with the ticket", sent.get("ok") is True and any(m["id"] == sent["id"] and m["ticket_id"] == T3 for m in http("GET", vpath + f"/api/chat?after={sent['id']-1}")["messages"]), sent)
check("chat_send refuses a ticket from outside the branch", tool("chat_send", branch="DEL", text="x", ticket_id="2026-Jan-TKT-11111").get("ok") is False)
t0 = time.time(); empty = tool("chat_wait", branch="DEL", after_id=sent["id"], wait_seconds=2)
check("chat_wait returns empty after its wait", empty["messages"] == [] and 1.5 <= time.time() - t0 < 10 and empty["remaining_seconds"] > 3000, empty)
import threading
posted = {}
def later():
    time.sleep(1.0); posted["t"] = time.time()
    posted["msg"] = http("POST", vpath + "/api/chat", {"text": "Spares se Ravi ji bol rahe hain", "via": "voice", "raw_transcript": "spares se ravi ji bol rahe hain"})
th = threading.Thread(target=later); th.start()
got = tool("chat_wait", branch="DEL", after_id=sent["id"], wait_seconds=20); woke = time.time(); th.join()
c1 = posted["msg"]
check("chat_wait wakes the moment he writes", [m["id"] for m in got["messages"]] == [c1["id"]] and woke - posted["t"] < 1.0, (got, round(woke - posted["t"], 3)))
pg = http("GET", vpath + f"/api/chat?after={c1['id']}&rtt=180")
check("his page sees his message read and the assistant typing", pg["read_up_to"] >= c1["id"] and pg["agent_state"] == "typing", pg)
check("page speed from his phone shown on the admin page", "180 ms" in http("GET", f"/admin/{ADMIN}/DEL", raw=True))
ws_bad = tool("save_workspace", branch="DEL", ticket_id=T3, status="clarifying", slots={"who": {"value": "Ravi", "message_ids": [sent["id"]]}})
check("draft citing the agent's own message rejected", ws_bad.get("ok") is False, ws_bad)
ws_nocite = tool("save_workspace", branch="DEL", ticket_id=T3, status="clarifying", slots={"when": {"value": "Friday", "message_ids": []}})
check("draft value without a source message rejected", ws_nocite.get("ok") is False, ws_nocite)
ws = tool("save_workspace", branch="DEL", ticket_id=T3, status="clarifying", question_id=lqid,
          slots={"what": {"value": "part", "message_ids": [c1["id"]]}, "who": {"value": "Ravi (spares)", "message_ids": [c1["id"]]}, "when": {"value": None, "message_ids": []}},
          open_issues="date not given", next_move="ask by when")
check("draft saved with cited messages", ws.get("ok") is True, ws)
wsm = tool("get_memory", branch="DEL")["workspaces_unconfirmed"]
check("draft visible to the next session", len(wsm) == 1 and wsm[0]["slots"]["who"]["value"] == "Ravi (spares)" and wsm[0]["slots"]["when"]["value"] is None, wsm)
check("draft visible on the admin page", "ask by when" in http("GET", f"/admin/{ADMIN}/DEL", raw=True))
tool("save_workspace", branch="DEL", ticket_id=T2, status="paused", slots={}, next_move="come back to control box")
check("drop removes a draft", tool("save_workspace", branch="DEL", ticket_id=T2, status="drop").get("dropped") is True
      and [w["ticket_id"] for w in tool("get_memory", branch="DEL")["workspaces_unconfirmed"]] == [T3])
tool("chat_send", branch="DEL", text="Kab tak aayega?", ticket_id=T3)
gc = tool("get_chat", branch="DEL")
check("get_chat returns today's chat with via, without going online", any(m["id"] == c1["id"] and m["via"] == "voice" for m in gc["messages"]), gc)
check("typing stops once the reply is sent", http("GET", vpath + "/api/chat?after=0")["agent_state"] == "listening")
c2 = http("POST", vpath + "/api/chat", {"text": "Friday tak aa jayega, haan sahi hai", "via": "typed"})
ag = [m for m in http("GET", vpath + "/api/chat?after=0")["messages"] if m["role"] == "agent"][0]
check("an agent message cannot be bound as his answer", tool("record_chat_answer", branch="DEL", question_id=lqid, message_ids=[c1["id"], ag["id"]]).get("ok") is False)
check("unknown message ids refused", tool("record_chat_answer", branch="DEL", question_id=lqid, message_ids=[999999]).get("ok") is False)
live = tool("record_chat_answer", branch="DEL", question_id=lqid, message_ids=[c1["id"], c2["id"]])
check("chat answer built from his own messages", live.get("ok") is True and live["answer_text"] == "Spares se Ravi ji bol rahe hain\nFriday tak aa jayega, haan sahi hai", live)
check("committing the answer clears the draft", tool("get_memory", branch="DEL")["workspaces_unconfirmed"] == [])
check("a question can be answered once", tool("record_chat_answer", branch="DEL", question_id=lqid, message_ids=[c2["id"]]).get("ok") is False)
pl = [x for x in tool("get_pending_answers", branch="DEL")["answers"] if x["answer_id"] == live["answer_id"]]
check("chat answer pending, bound to its ticket, marked live_chat", len(pl) == 1 and pl[0]["ticket_id"] == T3 and pl[0]["answer_kind"] == "live_chat", pl)
lj = tool("propose_update", branch="DEL", ticket_id=T3, answer_id=live["answer_id"], verdict="clear", status="Part Pending", owner="Spares",
          owner_name="Ravi", pending_item="part", promised_date="2026-12-18", quote="Ravi ji bol rahe hain Friday tak aa jayega",
          summary="Part from spares (Ravi), expected Fri 18-Dec.", next_action="Ask on 18-Dec", next_follow_up="2026-12-18")
check("chat answer judged and saved with a quote across his messages", lj.get("saved") is True, lj)
fake = tool("propose_update", branch="DEL", ticket_id=T3, answer_id=live["answer_id"], verdict="clear", status="Closed",
            quote="machine theek ho gayi", summary="Closed.", next_action="Close in CRM")
check("a quote he never wrote is rejected", fake.get("saved") is False, fake)
tool("chat_send", branch="DEL", text="Ek aur: control box wala kaam kahan tak pahuncha?", ticket_id=T2)  # never answered
tool("chat_end", branch="DEL", text="Dhanyavaad! Kal baat karte hain.")
check("chat_end takes the assistant offline on his page", http("GET", vpath + "/api/chat?after=0")["online"] is False)
late = http("POST", vpath + "/api/chat", {"text": "Sir ek aur baat, Patel ji ka motor aa gaya", "via": "typed"})
check("messages written while offline reach the next run", [m["id"] for m in tool("get_pending_answers", branch="DEL")["unread_chat"]] == [late["id"]])

t = tool("get_ticket", branch="DEL", ticket_id=T1)["ticket"]
check("memory fields set from quote", t["owner_name"] == "Ravi" and t["promised_date"] == "2026-12-14" and t["belief_status"] == "Part Pending", t)
check("review queue has 5 (3 proposals + 2 people)", len(tool("get_review_queue", branch="DEL")) == 5)

r_bad = tool("save_report", branch="DEL", markdown="Report mentions 2026-Jan-TKT-11111 which is not Northtown")
check("report with unknown ticket rejected", r_bad.get("ok") is False, r_bad)
# review gate: every ticket asked in the chat today needs a verdict before the report can go to management
gap = tool("save_report", branch="DEL", markdown=f"# Northtown report\n- {T1}: motor part from spares (Ravi) by 14-Dec")
check("report refused until every ticket asked in chat has a verdict", gap.get("ok") is False and any("no verdict" in g for g in gap.get("gaps", [])), gap)
for g in gap.get("gaps") or []:
    tid = g.split(":")[0].strip()
    if tid.startswith("20"):
        tool("propose_update", branch="DEL", ticket_id=tid, verdict="no_answer", summary="No clear answer in chat.",
             next_action="Ask again", next_follow_up="2026-12-20")
r_ok = tool("save_report", branch="DEL", markdown=f"# Northtown report\n- {T1}: motor part from spares (**Ravi**) by 14-Dec")
check("report sent once the review is done", r_ok.get("ok") is True and r_ok.get("status") == "sent to management", r_ok)
check("admin page shows it as sent", "sent" in http("GET", f"/admin/{ADMIN}/DEL", raw=True))
if MGMT:
    mp = http("GET", f"/m/{MGMT}", raw=True)
    check("management page shows the sent report", "Northtown report" in mp and "<b>Ravi</b>" in mp, mp[:300])
    check("management page needs the secret", http_status(f"/m/wrong-secret") == 404)

# ---- table rounds: he submits once, Claude is woken, reviews, follow-ups only when needed ----
fs = tool("chat_start", branch="DEL", minutes=5, greeting="Namaste! Table mein answers bhar ke Submit kijiye.")
seq0 = fs["form_seq"]
fq = tool("ask_questions", branch="DEL", questions=[{"ticket_id": T2, "question": "Control box: kya pending hai, kaun dekh raha hai, kab tak?", "kind": "follow_up", "evidence": "Daily says control box problem"}])
check("a follow-up on a machine asked today is not blocked by the daily cap", fq["accepted"] == 1, fq)
fqid = fq["question_ids"][0]
fv = http("GET", vpath + "/api/form")
row = [r for r in fv["rows"] if r["question_id"] == fqid]
check("the row is in his table, open, marked follow-up", len(row) == 1 and row[0]["status"] == "open" and row[0]["follow_up"] is True, row)
check("an empty submit is refused", http("POST", vpath + "/api/form", {"items": [{"question_id": fqid, "text": "  "}]}).get("ok") is False)
fpost = {}
def submit_later():
    time.sleep(1.0); fpost["t"] = time.time()
    fpost["r"] = http("POST", vpath + "/api/form", {"items": [{"question_id": fqid, "text": "Control box Northtown lab mein hai, Arjun ji Tuesday tak bhej denge", "via": "typed"}]})
th = threading.Thread(target=submit_later); th.start()
fw = tool("form_wait", branch="DEL", after_seq=seq0, after_message_id=fs["last_message_id"], wait_seconds=20); fwoke = time.time(); th.join()
check("form_wait wakes the moment he submits", fw["submitted"] is True and any(a["question_id"] == fqid for a in fw["answers"]) and fwoke - fpost["t"] < 1.5, (fw, round(fwoke - fpost["t"], 3)))
check("his page shows the review in progress", http("GET", vpath + "/api/form")["form_state"] == "reviewing")
tool("chat_end", branch="DEL", text="ok")
gr = tool("save_report", branch="DEL", markdown="# report during review")
check("report refused while a submission is in review", gr.get("ok") is False and any("review_done" in g for g in gr.get("gaps", [])), gr)
fa = [a for a in fw["answers"] if a["question_id"] == fqid][0]
fp = tool("propose_update", branch="DEL", ticket_id=T2, answer_id=fa["answer_id"], verdict="clear", status="Part Pending", owner="Engineer",
          owner_name="Arjun", pending_item="control box", promised_date="2026-12-15", quote="Arjun ji Tuesday tak bhej denge",
          summary="Control box at Northtown lab, Arjun sends by Tue 15-Dec.", next_action="Ask on 15-Dec", next_follow_up="2026-12-15")
check("table answer judged with a quote", fp.get("saved") is True, fp)
rd = tool("review_done", branch="DEL", note="Sab clear, dhanyavaad")
check("review done with no open rows: his page says all done", rd["open_rows"] == 0 and http("GET", vpath + "/api/form")["form_state"] == "done", rd)
r2 = tool("save_report", branch="DEL", markdown=f"# Northtown report\n- {T2}: control box, Arjun, by 15-Dec")
check("report sent after the table review", r2.get("ok") is True, r2)

# ---- one confirmed remark per ticket; it goes stale when the sheet shows the ticket again ----
st = tool("sync_tickets", branch="DEL", mode="daily", source="Daily report", tickets=[{"ticket_id": T2, "quantity": 10,
      "daily_story": ["2026-12-07: Engineer B | Progress - working | qty 10", "2026-12-08 onwards: not on the sheet for 3 sheet days"],
      "last_seen_on_sheet": "2026-12-07", "daily_status": "Progress", "daily_remark": "working", "daily_date": "2026-12-07"}])
gt = tool("get_ticket", branch="DEL", ticket_id=T2)["ticket"]
check("the sheet story and quantity are kept per ticket", gt["quantity"] == 10 and len(gt["daily_story"]) == 2 and gt["last_seen_on_sheet"] == "2026-12-07", gt)
bad_cr = tool("propose_update", branch="DEL", ticket_id=T2, answer_id=fa["answer_id"], verdict="clear", quote="Arjun ji Tuesday tak bhej denge",
              confirmed_remark="Control box with Arjun, sent by Tuesday", machines_total=10, machines_done=11, summary="x", next_action="y")
check("more machines done than on the ticket is refused", bad_cr.get("saved") is False, bad_cr)
cr = tool("propose_update", branch="DEL", ticket_id=T2, answer_id=fa["answer_id"], verdict="clear", quote="Arjun ji Tuesday tak bhej denge",
          confirmed_remark="Control box at Northtown lab with Arjun; sent back by Tue 15-Dec", promised_date="2026-12-15",
          machines_total=10, machines_done=7, summary="Control box with Arjun, back by Tue 15-Dec.", next_action="Check on 15-Dec")
mt = [t for t in tool("get_memory", branch="DEL")["tickets"] if t["ticket_id"] == T2][0]
check("confirmed remark saved with machines done", cr.get("saved") is True and mt["confirmed_remark"].startswith("Control box at Northtown lab") and mt["machines_done"] == 7 and not mt["remark_stale"], (cr, mt))
tool("sync_tickets", branch="DEL", mode="daily", source="Daily report", tickets=[{"ticket_id": T2, "last_seen_on_sheet": "2099-01-05",
      "daily_status": "Progress", "daily_remark": "not working again", "daily_date": "2099-01-05"}])
mt = [t for t in tool("get_memory", branch="DEL")["tickets"] if t["ticket_id"] == T2][0]
check("remark goes stale when the sheet shows the ticket again", mt["remark_stale"] == 1 and "not working again" in (mt["stale_reason"] or ""), mt)
tool("propose_update", branch="DEL", ticket_id=T2, answer_id=fa["answer_id"], verdict="clear", quote="Arjun ji Tuesday tak bhej denge",
     confirmed_remark="Re-confirmed: control box with Arjun, back Tue 15-Dec", summary="Re-confirmed.", next_action="Check on 15-Dec")
mt = [t for t in tool("get_memory", branch="DEL")["tickets"] if t["ticket_id"] == T2][0]
check("re-confirming clears the stale mark", mt["remark_stale"] == 0 and mt["confirmed_remark"].startswith("Re-confirmed"), mt)

check("escalate", tool("escalate", branch="DEL", ticket_id=T3, reason="293 days, no owner")["ok"] is True)
check("escalated ticket listed on the admin page", "Undo escalation" in http("GET", f"/admin/{ADMIN}/DEL", raw=True))
http("POST", f"/admin/{ADMIN}/DEL/unescalate/{T3}", b"", raw=True)
check("admin can undo an escalation", not tool("get_ticket", branch="DEL", ticket_id=T3)["ticket"]["escalated"])
tool("escalate", branch="DEL", ticket_id=T3, reason="293 days, no owner")
check("log_run", tool("log_run", branch="DEL", mode="weekly", notes="e2e", stats={"a": 1}, decisions=[{"decision": "x", "reason": "y"}])["ok"])
d = tool("sync_tickets", branch="DEL", mode="daily", source="Daily report", tickets=checks["tickets"][:5])
check("daily sync does not archive", d["archived"] == 0 and d["updated"] == 5, d)
t = tool("get_ticket", branch="DEL", ticket_id=T1)["ticket"]
check("daily sync keeps agent beliefs", t["owner_name"] == "Ravi", t)
w = tool("sync_tickets", branch="DEL", mode="weekly", source="CRM paste 2026-12-14", tickets=[x for x in checks["tickets"] if x["ticket_id"] != T1])
check("weekly sync archives ticket no longer open in CRM", w["archived"] == 1, w)
check("admin home loads", "Last run" in http("GET", f"/admin/{ADMIN}", raw=True))
check("wrong admin secret 404", "Not found" in http("GET", "/admin/nope", raw=True))

# ---- Tuesday: weekly table with pre-filled rows, cloud review on Submit, frozen report on the management page ----
import datetime as _dt
def wait_for(cond, secs=6.0):
    end = time.time() + secs
    while time.time() < end:
        if cond(): return True
        time.sleep(0.2)
    return cond()
today = tool("get_branch_info", branch="DEL")["today"]
plus = lambda n: (_dt.date.fromisoformat(today) + _dt.timedelta(days=n)).isoformat()
open_ids = [t["ticket_id"] for t in tool("get_memory", branch="DEL")["tickets"] if not t["escalated"]]
WA, WB = open_ids[0], open_ids[1]
wq = tool("ask_questions", branch="DEL", weekly=True, questions=[
    {"ticket_id": WA, "kind": "weekly_confirm", "question": "Sheet says the board is fitted and trial is pending. Is this right?", "prefill": "Board fitted, trial run with customer on Thursday"},
    {"ticket_id": WB, "kind": "new", "question": "Not on the sheet for 6 days. Why is it open and when will it close?"},
    {"ticket_id": open_ids[2], "kind": "weekly_confirm", "question": "Is this remark still right for this machine?", "prefill": "ok"}])
check("weekly rows accepted past the daily cap, bad prefill refused", wq["accepted"] == 2 and wq["rejected"][0]["reason"].startswith("prefill"), wq)
owx = tool("open_week", branch="DEL", deadline=(_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(days=7)).isoformat())
check("a deadline a week away is refused (window is Saturday-Tuesday)", owx.get("ok") is False and "4 days" in owx.get("error", ""), owx)
ow = tool("open_week", branch="DEL", deadline=(_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(hours=2)).isoformat())
check("weekly table opened with a deadline", ow.get("ok") is True, ow)
fv = http("GET", vpath + "/api/form")
check("his page knows when the window closes and it is still open", fv.get("window_closed") is False and fv.get("closes_label") and fv.get("next_round_label", "").startswith("Sat "), (fv.get("window_closed"), fv.get("closes_label"), fv.get("next_round_label")))
pre = [r for r in fv["rows"] if r["ticket_id"] == WA and r["status"] == "open"]
check("his table shows the suggested remark on the row", len(pre) == 1 and pre[0]["prefill"].startswith("Board fitted"), pre)
qa, qb = wq["question_ids"]
sp = http("POST", vpath + "/api/form", {"items": [{"question_id": qa, "text": "Board fitted, trial run with customer on Thursday", "via": "confirm"}]})
check("he submits part of the table (one ticked row)", sp.get("ok") is True and sp["saved"] == 1, sp)
if FAKE:
    check("Submit starts a cloud review session at once", wait_for(lambda: len(fires) == 1), fires)
    check("the start request carries the token and the branch", fires and fires[0]["auth"] == "Bearer e2e-token" and "branch=DEL task=review" in fires[0]["text"], fires)
    check("his page shows the assistant starting", http("GET", vpath + "/api/form")["form_state"] == "queued")
    sp2 = http("POST", vpath + "/api/form", {"items": [{"question_id": qb, "text": "Customer ne payment roka hai, Sameer 20 tarikh tak close karega", "via": "typed"}]})
    time.sleep(1.5)
    check("a second submit while a review runs does not start a second session", sp2.get("ok") is True and len(fires) == 1, fires)
    adm = http("GET", f"/admin/{ADMIN}/DEL", raw=True)
    check("admin page shows the last cloud start", "Cloud review" in adm and "session_e2e" in adm)
else:
    http("POST", vpath + "/api/form", {"items": [{"question_id": qb, "text": "Customer ne payment roka hai, Sameer 20 tarikh tak close karega", "via": "typed"}]})
# the cloud session: pick up what he submitted, judge it, finish
fw = tool("form_wait", branch="DEL", after_seq=0, after_message_id=10**9, wait_seconds=1)
got = {a["question_id"]: a for a in fw["answers"]}
check("the review session gets both submitted rows, the ticked one marked as confirmed", qa in got and qb in got and got[qa]["answer_kind"] == "form_confirmed", fw["answers"])
pa = tool("propose_update", branch="DEL", ticket_id=WA, answer_id=got[qa]["answer_id"], verdict="clear", quote="trial run with customer on Thursday",
          confirmed_remark="Board fitted; trial run with customer, then close", remark_status="Work in progress", promised_date=plus(2), summary=f"Board fitted, trial, closes {plus(2)}.", next_action="Check after trial")
pb = tool("propose_update", branch="DEL", ticket_id=WB, answer_id=got[qb]["answer_id"], verdict="clear", quote="Sameer 20 tarikh tak close karega",
          confirmed_remark="Customer holding payment; Sameer closes it by the 20th", remark_status="Waiting for customer", promised_date=plus(40), summary=f"Payment hold, closes {plus(40)}.", next_action="Check on the 20th")
check("both weekly answers judged", pa.get("saved") and pb.get("saved"), (pa, pb))
pv = tool("weekly_preview", branch="DEL")
allt = {t["ticket_id"]: t for g in pv["stages"] for t in g["tickets"]}
allt.update({t["ticket_id"]: t for t in pv["mismatch"]})
check("his answer's category reaches the report (coordinator status column)", allt[WA].get("remark_status") == "Work in progress" and pv["metrics"]["by_remark_status"].get("Waiting for customer") == 1, (allt[WA].get("remark_status"), pv["metrics"].get("by_remark_status")))
bad_rs = tool("propose_update", branch="DEL", ticket_id=WA, answer_id=got[qa]["answer_id"], verdict="clear", quote="trial run with customer on Thursday", remark_status="Nearly done", summary=f"Board fitted, trial, closes {plus(2)}.", next_action="Check after trial")
check("a category outside the fixed list is refused", bad_rs.get("saved") is False and "remark_status" in " ".join(bad_rs.get("errors", [])), bad_rs)
check("colours are set by code: 2 days green, 40 days red", allt[WA]["colour"] == "green" and allt[WB]["colour"] == "red" and "more than 30" in allt[WB]["why"], (allt.get(WA), allt.get(WB)))
check("preview lists the open review as a gap", any("review_done" in g for g in pv["gaps"]), pv["gaps"])
sw = tool("save_weekly_report", branch="DEL", note="## This week\n- Two tickets confirmed; one needs a decision on payment.")
check("weekly report refused while the review is open", sw.get("ok") is False, sw)
rd = tool("review_done", branch="DEL", note="Thank you, all clear")
check("review_done does not start another session when nothing is waiting", rd.get("next_review_started") is False, rd)
check("the review is told the weekly table is open and fully answered", fw.get("weekly_table_open") is True and rd.get("weekly_table_open") is True and rd.get("weekly_rows_unanswered") == 0, (fw.get("weekly_table_open"), rd))
sw = tool("save_weekly_report", branch="DEL", note=f"## This week\n- {WB}: customer holding payment, needs a decision.")
check("weekly report sent to management", sw.get("ok") is True and sw["metrics"]["open_total"] >= 1, sw)
fv = http("GET", vpath + "/api/form")
check("the weekly table closes: unanswered rows expired, page says sent", fv["form_state"] == "done" and not [r for r in fv["rows"] if r["status"] == "open"], fv["form_state"])
check("after the report his page shows closed until next Saturday 9:30", fv.get("weekly_table_open") is False and fv.get("window_closed") is True and fv.get("next_round_label", "").endswith("9:30 am"), (fv.get("window_closed"), fv.get("next_round_label")))
if MGMT:
    mp = http("GET", f"/m/{MGMT}", raw=True)
    check("management page: grouped by coordinator status with clickable rows, his remark and words, and the status-based trend",
          "week ending" in mp.lower() and "Tickets by coordinator status" in mp and 'data-open="g-DEL-' in mp and "Show tickets" in mp
          and "customer holding payment" in mp.lower() and "His words:" in mp and "What the team says" in mp and "Aging (days)" in mp
          and "week by week (by coordinator status)" in mp and "Expand all" in mp, mp[:400])
    check("management page: no top summary, no stage tables, no note", "Open tickets by stage" not in mp and 'class="kpis"' not in mp and 'class="note"' not in mp and "needs a decision" not in mp)
    http("POST", f"/admin/{ADMIN}/DEL/rebuild-week", b"", ctype="application/x-www-form-urlencoded", raw=True)
    check("rebuilding the last weekly report keeps it on the management page", http_status(f"/m/{MGMT}/DEL/{sw['report_id']}") == 200 and "customer holding payment" in http("GET", f"/m/{MGMT}", raw=True).lower())
    check("a past week opens on its own page", http_status(f"/m/{MGMT}/DEL/{sw['report_id']}") == 200 and http_status(f"/m/{MGMT}/DEL/99999") == 404)
if FAKE:
    # there is no button to send the report: it waits until every row is answered and reviewed
    cq = tool("ask_questions", branch="DEL", weekly=True, questions=[{"ticket_id": open_ids[2], "question": "Is the trial done, and when will this machine's ticket close?"}])
    tool("open_week", branch="DEL", deadline=(_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(hours=2)).isoformat())
    fv = http("GET", vpath + "/api/form")
    check("his page has no Finish button and the old finish address is gone",
          'id="finish"' not in http("GET", vpath, raw=True) and http_status(vpath + "/api/finish") != 200 and fv.get("weekly_rows_unanswered", 0) >= 1)
    early = tool("save_weekly_report", branch="DEL", note="## Too early\n- One row is still unanswered on his page.")
    check("the report is refused while a row is unanswered before the Tuesday close", early.get("ok") is False and any("unanswered" in g for g in early.get("gaps", [])), early)
    # an answer without a date (the customer has not replied, our man is chasing) is kept, and reported fairly
    http("POST", vpath + "/api/form", {"items": [{"question_id": cq["question_ids"][0], "text": "followup kr rhe hai abhi koi update nhi h, farhan follow up kr rha hai", "via": "typed"}]})
    wait_for(lambda: len(fires) > 0 and "task=review" in fires[-1]["text"])
    fw2 = tool("form_wait", branch="DEL", after_seq=0, after_message_id=10**9, wait_seconds=1)
    ca = [x for x in fw2["answers"] if x["question_id"] == cq["question_ids"][0]][0]
    pc = tool("propose_update", branch="DEL", ticket_id=open_ids[2], answer_id=ca["answer_id"], verdict="vague", quote="farhan follow up kr rha hai",
              owner="Customer", owner_name="Farhan", pending_item="Customer approval of quotation",
              confirmed_remark="Quotation sent; customer has not replied yet, Farhan is following up", summary="Waiting for customer approval; Farhan following up; no date.", next_action="Ask for a cut-off date")
    tool("review_done", branch="DEL", note="Thik hai")
    pv2 = tool("weekly_preview", branch="DEL")
    ct = {t["ticket_id"]: t for g in pv2["stages"] for t in g["tickets"]}
    ct.update({t["ticket_id"]: t for t in pv2["mismatch"]})
    cc = ct.get(open_ids[2], {})
    check("an answer without a date is kept as the remark and shown as waiting on the customer, not 'no confirmed remark'",
          pc.get("saved") and cc.get("remark", "").startswith("Quotation sent") and cc.get("why") == "no close date, waiting on customer" and cc.get("waiting_on") == "Customer" and pv2["metrics"]["waiting_on_customer"] >= 1, (pc, cc))
    n0 = len(fires)
    http("GET", "/__scheduled?cron=*/5+*+*+*+*", raw=True); time.sleep(1.5)
    check("all rows reviewed: no early finalize from the cron within 5 minutes (the review session sends it)", len(fires) == n0, fires[n0:])
    fs2 = tool("save_weekly_report", branch="DEL", note="## All answered\n- Every row answered and reviewed; report sent on its own.")
    check("once every row is answered and reviewed the report is sent", fs2.get("ok") is True and http("GET", vpath + "/api/form").get("weekly_table_open") is False, fs2)
    # nobody finished the next week's table by the deadline: the cron starts a session to finalise the report
    lq = tool("ask_questions", branch="DEL", weekly=True, questions=[{"ticket_id": open_ids[3], "question": "Still open after the trial, why and by when will it close?"}])
    tool("open_week", branch="DEL", deadline=(_dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(minutes=1)).isoformat())
    fv = http("GET", vpath + "/api/form")
    check("after the Tuesday close his page is closed but still shows the table", fv.get("weekly_table_open") is True and fv.get("window_closed") is True, fv.get("window_closed"))
    late = http("POST", vpath + "/api/form", {"items": [{"question_id": lq["question_ids"][0], "text": "Trial done, closing Monday", "via": "typed"}]})
    check("a submit after the Tuesday close is refused with the next round", late.get("ok") is False and "closed" in late.get("error", "") and "Next round" in late.get("error", ""), late)
    n0 = len(fires)
    http("GET", "/__scheduled?cron=*/5+*+*+*+*", raw=True)
    check("after the deadline the cron starts a session to finalise", wait_for(lambda: len(fires) == n0 + 1) and "task=finalize" in fires[-1]["text"], fires[-1:])
    fs3 = tool("save_weekly_report", branch="DEL", note="## Tuesday close\n- One row was not answered by the close; it is red.")
    check("after the Tuesday close the report is sent with the unanswered row in red", fs3.get("ok") is True, fs3)
    # admin takes that report back and reopens the unanswered rows
    http("POST", f"/admin/{ADMIN}/DEL/reopen-week", b"confirm=DEL", ctype="application/x-www-form-urlencoded", raw=True)
    fv = http("GET", vpath + "/api/form")
    reopened = [r for r in fv["rows"] if r["question_id"] == lq["question_ids"][0] and r["status"] == "open"]
    check("reopen: the unanswered row is back on his page, window open until the coming Tuesday 19:00",
          fv.get("weekly_table_open") is True and fv.get("window_closed") is False and reopened and fv.get("closes_label", "").startswith("Tue "), (fv.get("closes_label"), len(reopened)))
    if MGMT:
        check("reopen: the withdrawn report no longer shows on the management page", http_status(f"/m/{MGMT}/DEL/{fs3['report_id']}") == 404)
# wiping a branch must leave a working page at once (newer columns re-added, not only the base tables)
http("POST", f"/admin/{ADMIN}/DEL/purge", b"confirm=DEL", ctype="application/x-www-form-urlencoded", raw=True)
check("after a purge the memory is empty and his page still loads", tool("get_branch_info", branch="DEL")["stats"]["active"] == 0 and http_status(vpath + "/api/form") == 200)
# every page's script must actually parse in a browser engine (a syntax error leaves the page stuck on "Loading...")
import shutil, subprocess, tempfile, os
if shutil.which("node"):
    for name, path in [("coordinator page", vpath), ("admin page", f"/admin/{ADMIN}/DEL")] + ([("management page", f"/m/{MGMT}")] if MGMT else []):
        bad = []
        for js in re.findall(r"<script>(.*?)</script>", http("GET", path, raw=True), re.S):
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as f: f.write(js)
            r = subprocess.run(["node", "--check", f.name], capture_output=True, text=True); os.unlink(f.name)
            if r.returncode: bad.append(r.stderr[:300])
        check(f"{name} script parses (node --check)", not bad, bad)
else:
    print("SKIP page script syntax check (node not found)")
print(f"\n{check.failed} failed")
sys.exit(1 if check.failed else 0)
