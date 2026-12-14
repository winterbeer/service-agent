#!/usr/bin/env python3
"""Deterministic checks for one branch's daily report workbook.

Reads the branch Google Sheet (exported as .xlsx) and prints JSON for the
`sync_tickets` MCP tool. No AI here: same input, same output, every time.

Sources inside the workbook (first one found is used for CRM facts):
  1. a tab whose name starts with "CRM"  -> raw weekly CRM paste (crawler columns)
  2. a tab named "pending"                  -> a prepared cross-check table
The "Daily Work Report" tab is always read for the coordinator's daily entries.

Usage:
  python3 run_checks.py WORKBOOK.xlsx --branch DEL [--today 2026-12-10] [--crm-as-of 2026-12-07] [--out checks.json]
"""
import argparse, json, re, sys, datetime as dt
from collections import Counter, defaultdict
import openpyxl

TICKET = re.compile(r"20\d\d-[A-Za-z]{3}-TKT-\d+")
VAGUE = {"working", "machine checked", "board problem", "also electronic problem", "problem in control box",
         "fault in control box", "checking", "in progress", "pending", "ok", "-", "progress"}
OTHER_BRANCH_HINTS = {  # branch code -> lower-case place names that hint a ticket belongs elsewhere (example values)
    "BLR": ["bangalore", "bengaluru", "blr"], "MUM": ["mumbai", "thane"]}


def s(v):
    return "" if v is None else str(v).strip()


def to_date(v):
    if isinstance(v, dt.datetime): return v.date()
    if isinstance(v, dt.date): return v
    t = s(v)
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%d-%b-%Y", "%d %b %Y", "%Y-%m-%d %H:%M:%S", "%d-%m-%Y %H:%M"):
        try: return dt.datetime.strptime(t[:len(dt.datetime.now().strftime(fmt))] if False else t, fmt).date()
        except ValueError: pass
    m = re.match(r"(\d{4}-\d{2}-\d{2})", t)
    return dt.date.fromisoformat(m.group(1)) if m else None


def parse_daily(wb):
    ws = next((w for w in wb.worksheets if w.title.strip().lower().startswith("daily")), None)
    if ws is None: return [], []
    date, out, warnings = None, [], []
    for r in ws.iter_rows(values_only=True):
        cells = [s(x) for x in list(r[:13]) + [None] * (13 - len(r[:13]))]
        joined = " ".join(cells)
        m = re.search(r"Daily Engineers Update\s*\((\d\d)/(\d\d)/(\d{4})\)", joined, re.I)
        if m:
            date = f"{m.group(3)}-{m.group(2)}-{m.group(1)}"; continue
        if not date or cells[1].lower() in ("deputed engineers", ""): continue
        ids = cells[2].split("\n")
        cols = {k: cells[i].split("\n") for k, i in [("company", 3), ("machine", 6), ("quantity", 7), ("work", 8), ("status", 11), ("remark", 12)]}
        for j, t in enumerate(ids):
            for tid in TICKET.findall(t):
                def g(k):
                    v = cols[k]
                    return v[j].strip() if j < len(v) else (v[0].strip() if len(v) == 1 else "")
                out.append(dict(date=date, engineer=cells[1], ticket=tid, company=g("company"),
                                status=g("status"), remark=g("remark"), work=g("work"), quantity=g("quantity")))
    return out, warnings


DAY_COLS = [("sn", 0), ("engineer", 1), ("ticket", 2), ("company", 3), ("location", 4), ("service_type", 5),
            ("machine", 6), ("quantity", 7), ("work", 8), ("charges", 9), ("spares", 10), ("status", 11), ("remark", 12)]


def parse_day_blocks(wb):
    """Every row of every 'Daily Engineers Update (dd/mm/yyyy)' block, raw, keyed by ISO date (sheet order)."""
    ws = next((w for w in wb.worksheets if w.title.strip().lower().startswith("daily")), None)
    blocks, date = {}, None
    if ws is None: return blocks
    for r in ws.iter_rows(values_only=True):
        cells = [s(x) for x in list(r[:13]) + [None] * (13 - len(r[:13]))]
        m = re.search(r"Daily Engineers Update\s*\((\d\d)/(\d\d)/(\d{4})\)", " ".join(cells), re.I)
        if m:
            date = f"{m.group(3)}-{m.group(2)}-{m.group(1)}"; blocks[date] = []; continue
        if not date or cells[1].lower() in ("deputed engineers", ""): continue
        blocks[date].append({k: cells[i] for k, i in DAY_COLS})
    return blocks


def day_visits(rows, crm_by_id, by_ticket, date, as_of=""):
    """One entry per visit line of a day (an engineer row can stack several tickets with line breaks)."""
    out = []
    for row in rows:
        parts = {k: [x.strip() for x in v.split("\n")] for k, v in row.items()}
        n = max(len(parts["ticket"]), len(parts["company"]), 1)
        for j in range(n):
            def g(k):
                v = parts[k]
                return v[j] if j < len(v) else (v[0] if len(v) == 1 else "")
            tid = (TICKET.findall(g("ticket")) or [None])[0]
            status, remark = g("status"), g("remark")
            prev = [f"{d['date']}: {d['status'] or '-'} - {d['remark'] or '-'}"
                    for d in sorted(by_ticket.get(tid, []), key=lambda d: d["date"]) if d["date"] < date][-3:] if tid else []
            c = crm_by_id.get(tid) if tid else None
            out.append(dict(engineer=row["engineer"], ticket_id=tid, ticket_text=g("ticket") if not tid else "",
                            company=g("company"), location=g("location"), service_type=g("service_type"),
                            machine=g("machine"), quantity=g("quantity"), work=g("work"), charges=g("charges"),
                            spares=g("spares"), status=status, remark=remark,
                            status_filled=bool(status), remark_filled=bool(remark),
                            remark_vague=remark.strip().lower() in VAGUE,
                            crm_stage=c["stage"] if c else ("" if not tid else f"not in CRM open list as of {as_of} (closed there, or newer than that list)"),
                            crm_age_days=c["age_days"] if c else None, earlier_daily=prev))
    return out


STORY_DAYS = 14  # sheet days of history kept per ticket


def qty_of(v):
    m = re.search(r"\d+", s(v))
    return int(m.group(0)) if m else None


def sheet_story(hist, sheet_days):
    """Day-by-day story of one ticket over the last STORY_DAYS sheet days, including days it was missing.
    Starts at its first appearance in that window. Returns (story lines, last_seen, quantity, dropped)."""
    window = sheet_days[-STORY_DAYS:]
    by_date = defaultdict(list)
    for d in hist: by_date[d["date"]].append(d)
    seen_in = [d for d in window if d in by_date]
    last_seen = max((d["date"] for d in hist), default=None)
    qty = max((q for q in (qty_of(d.get("quantity")) for d in hist) if q), default=None)
    story = []
    if seen_in:
        for day in window[window.index(seen_in[0]):]:
            if day in by_date:
                for d in by_date[day]:
                    q = qty_of(d.get("quantity"))
                    story.append(f"{day}: {d['engineer']} | {d['status'] or '-'} - {d['remark'] or '-'}"
                                 + (f" | work: {d['work']}" if d.get("work") else "") + (f" | qty {q}" if q and q > 1 else ""))
            else:
                if story and story[-1].startswith("~"):
                    first, n = story[-1][1:].split("|")
                    story[-1] = f"~{first}|{int(n) + 1}"
                else:
                    story.append(f"~{day}|1")
    def show(line):
        if not line.startswith("~"): return line
        first, n = line[1:].split("|")
        return f"{first}: not on the sheet" if n == "1" else f"{first} onwards: not on the sheet for {n} sheet days"
    story = [show(x) for x in story]
    if not seen_in and hist:
        lastd = sorted(hist, key=lambda d: d["date"])[-1]
        story = [f"last on the sheet {lastd['date']} (more than {STORY_DAYS} sheet days ago): {lastd['engineer']} | "
                 f"{lastd['status'] or '-'} - {lastd['remark'] or '-'}"]
    # dropped: seen in the window, then missing for the last 2+ sheet days, and the last status was not Closed
    after = [d for d in window if last_seen and d > last_seen]
    last = sorted(hist, key=lambda d: d["date"])[-1] if hist else None
    dropped = bool(seen_in) and len(after) >= 2 and not (last and last["status"].strip().lower() == "closed")
    return story, last_seen, qty, dropped


def find_header(ws, must=("ticket id", "stage")):
    for i, r in enumerate(ws.iter_rows(min_row=1, max_row=15, values_only=True), start=1):
        low = [s(x).lower().rstrip(" *") for x in r]
        if all(any(m == c or m in c for c in low) for m in must):
            return i, low
    return None, None


def col(hdr, *names):
    for n in names:
        for i, h in enumerate(hdr):
            if h == n: return i
    for n in names:
        for i, h in enumerate(hdr):
            if n in h: return i
    return None


def from_crm_tab(ws, as_of):
    hrow, hdr = find_header(ws)
    if not hrow: raise SystemExit(f"Could not find a header row with 'Ticket ID' and 'Stage' in tab {ws.title}")
    c = {k: col(hdr, *v) for k, v in {
        "id": ["ticket id"], "stage": ["stage"], "created": ["ticket creation date", "created"],
        "assigned": ["assigned to"], "company": ["company name", "company"], "city": ["city"],
        "subject": ["ticket subject", "complaint"], "remark": ["engineer remarks", "crm engineer remark"],
        "part": ["part pending remarks"], "machine": ["machine", "model"], "type": ["type"]}.items()}
    rows = []
    for r in ws.iter_rows(min_row=hrow + 1, values_only=True):
        g = lambda k: s(r[c[k]]) if c[k] is not None and c[k] < len(r) else ""
        tid = g("id")
        if not TICKET.fullmatch(tid): continue
        stage = g("stage")
        if stage.lower() == "closed": continue
        created = to_date(r[c["created"]]) if c["created"] is not None else None
        remark = g("remark") + (f" | Part pending: {g('part')}" if g("part") else "")
        rows.append(dict(ticket_id=tid, stage=stage, created=created.isoformat() if created else None,
                         age_days=(as_of - created).days if created else None, assigned=g("assigned"),
                         company=g("company"), city=g("city"), machine=g("machine"), complaint=g("subject"),
                         crm_remark=remark.strip(" |")))
    return rows


def from_pending_tab(ws):
    hrow, hdr = find_header(ws, ("ticket id", "crm stage"))
    if not hrow: raise SystemExit("pending tab has no 'Ticket ID' / 'CRM stage' header")
    c = {k: col(hdr, v) for k, v in {"id": "ticket id", "stage": "crm stage", "created": "created", "age": "age (days)",
         "assigned": "assigned to (crm)", "company": "company", "city": "city", "machine": "machine model",
         "complaint": "complaint (crm)", "remark": "crm engineer remark"}.items()}
    rows = []
    for r in ws.iter_rows(min_row=hrow + 1, values_only=True):
        g = lambda k: s(r[c[k]]) if c[k] is not None and c[k] < len(r) else ""
        tid = g("id")
        if not TICKET.fullmatch(tid): continue
        created = to_date(r[c["created"]]) if c["created"] is not None else None
        age = r[c["age"]] if c["age"] is not None else None
        rows.append(dict(ticket_id=tid, stage=g("stage"), created=created.isoformat() if created else None,
                         age_days=int(float(age)) if age not in (None, "") else None, assigned=g("assigned"),
                         company=g("company"), city=g("city"), machine=g("machine"), complaint=g("complaint"),
                         crm_remark=g("remark")))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workbook"); ap.add_argument("--branch", required=True)
    ap.add_argument("--today"); ap.add_argument("--crm-as-of"); ap.add_argument("--out")
    ap.add_argument("--day", help="daily block to report as day_sheet (default: the latest block on the sheet)")
    a = ap.parse_args()
    today = dt.date.fromisoformat(a.today) if a.today else dt.date.today()
    wb = openpyxl.load_workbook(a.workbook, data_only=True, read_only=False)

    daily, warnings = parse_daily(wb)
    blocks = parse_day_blocks(wb)
    sheet_days = sorted(blocks)
    by_ticket = defaultdict(list)
    for d in daily: by_ticket[d["ticket"]].append(d)

    crm_ws = next((w for w in wb.worksheets if w.title.strip().lower().startswith("crm")), None)
    pending_ws = next((w for w in wb.worksheets if w.title.strip().lower() == "pending"), None)
    if crm_ws is not None:
        m = re.search(r"(\d{1,2})[-/ ]([A-Za-z]{3}|\d{1,2})[-/ ](\d{4})", crm_ws.title)
        as_of = dt.date.fromisoformat(a.crm_as_of) if a.crm_as_of else (to_date(m.group(0)) if m else None)
        if as_of is None:
            as_of = today; warnings.append(f"No date in tab name '{crm_ws.title}'; CRM as-of set to today. Pass --crm-as-of.")
        rows, source = from_crm_tab(crm_ws, as_of), f"CRM paste {as_of.isoformat()} ({crm_ws.title})"
    elif pending_ws is not None:
        as_of = dt.date.fromisoformat(a.crm_as_of) if a.crm_as_of else None
        for r in pending_ws.iter_rows(min_row=1, max_row=40, values_only=True):  # look for an as-of on the summary tab too
            pass
        if as_of is None and "summary" in wb.sheetnames:
            for r in wb["summary"].iter_rows(min_row=1, max_row=10, values_only=True):
                if s(r[0]).lower().startswith("as-of"): as_of = to_date(r[1])
        if as_of is None:
            as_of = today; warnings.append("CRM as-of date unknown; pass --crm-as-of.")
        rows, source = from_pending_tab(pending_ws), f"CRM via pending tab {as_of.isoformat()}"
    else:
        raise SystemExit("No CRM tab (name starting 'CRM') and no 'pending' tab found.")

    crm_ids = {r["ticket_id"] for r in rows}
    tickets = []
    for r in rows:
        hist = sorted(by_ticket.get(r["ticket_id"], []), key=lambda d: d["date"])
        with_status = [d for d in hist if d["status"] or d["remark"]]
        last = with_status[-1] if with_status else (hist[-1] if hist else None)
        flags = []
        if not hist: flags.append("MISSING_FROM_DAILY")
        elif not with_status: flags.append("NO_UPDATE")
        elif last and last["status"] and not last["remark"]: flags.append("STATUS_ONLY")
        if last and last["remark"].strip().lower() in VAGUE: flags.append("VAGUE")
        if last and last["status"].strip().lower() == "closed" and r["stage"].lower() != "closed": flags.append("CLOSED_MISMATCH")
        age = r["age_days"] or 0
        if r["stage"].lower() == "ok" and age >= 14: flags.append("STUCK_OK")
        if r["stage"].lower() == "part pending" and age >= 30: flags.append("LONG_PART_PENDING")
        recent = [d["remark"].strip().lower() for d in with_status[-3:]]
        if len(recent) == 3 and len(set(recent)) == 1: flags.append("SAME_REMARK_3_DAYS")
        low = (r["company"] + " " + r["city"]).lower()
        for code, hints in OTHER_BRANCH_HINTS.items():
            if code != a.branch and any(h in low for h in hints): flags.append(f"BRANCH_CHECK:{code}")
        story, last_seen, qty, dropped = sheet_story(hist, sheet_days)
        if dropped: flags.append("DROPPED_FROM_SHEET")
        if qty and qty > 1: flags.append("MULTI_MACHINE")
        r.update(daily_story=story, last_seen_on_sheet=last_seen, quantity=qty)
        r.update(daily_status=last["status"] if last else "", daily_remark=last["remark"] if last else "",
                 daily_date=last["date"] if last else "", flags=flags,
                 daily_history=[f"{d['date']}: {d['status'] or '-'} - {d['remark'] or '-'}" for d in with_status[-5:]])
        tickets.append(r)

    # Open on the daily report but not in CRM's open list: first seen at least 3 days before the
    # CRM date (so it should be in that paste) and still reported in the 7 days before it.
    cutoff = (as_of - dt.timedelta(days=7)).isoformat()
    old_enough = (as_of - dt.timedelta(days=3)).isoformat()
    daily_only = []
    for tid, hist in by_ticket.items():
        if tid in crm_ids: continue
        hist = sorted(hist, key=lambda d: d["date"])
        last = hist[-1]
        if hist[0]["date"] <= old_enough and last["date"] >= cutoff and last["status"].lower() != "closed":
            story, last_seen, qty, _ = sheet_story(hist, sheet_days)
            daily_only.append(dict(ticket_id=tid, stage="Not in CRM open list", company=last["company"],
                                   daily_story=story, last_seen_on_sheet=last_seen, quantity=qty,
                                   assigned=last["engineer"], daily_status=last["status"], daily_remark=last["remark"],
                                   daily_date=last["date"], flags=["DAILY_ONLY"], age_days=None,
                                   daily_history=[f"{d['date']}: {d['status'] or '-'} - {d['remark'] or '-'}" for d in hist[-5:]]))

    # The day's sheet as the coordinator filled it: what is planned, what is updated, what is still empty.
    crm_by_id = {t["ticket_id"]: t for t in tickets}
    day = a.day or (max(blocks) if blocks else None)
    day_sheet = previous_day = None
    if day and day in blocks:
        visits = day_visits(blocks[day], crm_by_id, by_ticket, day, as_of.isoformat())
        day_sheet = dict(date=day, visits=visits, counts=dict(
            visits=len(visits), with_ticket=sum(1 for v in visits if v["ticket_id"]),
            status_filled=sum(1 for v in visits if v["status_filled"]), remark_filled=sum(1 for v in visits if v["remark_filled"]),
            nothing_filled=sum(1 for v in visits if v["ticket_id"] and not v["status_filled"] and not v["remark_filled"])))
        earlier = sorted(d for d in blocks if d < day)
        if earlier:
            pv = day_visits(blocks[earlier[-1]], crm_by_id, by_ticket, earlier[-1], as_of.isoformat())
            previous_day = dict(date=earlier[-1], unfinished=[v for v in pv if v["ticket_id"] and (not v["status_filled"] or not v["remark_filled"] or v["remark_vague"])])

    # Tickets on the day's sheet (or yesterday's unfinished rows) that memory would not know yet: newer than the
    # CRM list. Added so the agent can ask about them; CRM facts arrive with the next weekly paste.
    known = {t["ticket_id"] for t in tickets + daily_only}
    for v in (day_sheet["visits"] if day_sheet else []) + (previous_day["unfinished"] if previous_day else []):
        tid = v["ticket_id"]
        if not tid or tid in known: continue
        known.add(tid)
        hist = sorted(by_ticket.get(tid, []), key=lambda d: d["date"])
        last = next((d for d in reversed(hist) if d["status"] or d["remark"]), None)
        story, last_seen, qty, _ = sheet_story(hist, sheet_days)
        daily_only.append(dict(ticket_id=tid, daily_story=story, last_seen_on_sheet=last_seen, quantity=qty or qty_of(v["quantity"]),
                               stage=f"On daily report, not in CRM list as of {as_of.isoformat()}",
                               company=v["company"], city=v["location"], machine=v["machine"], complaint=v["work"],
                               assigned=v["engineer"], daily_status=last["status"] if last else "",
                               daily_remark=last["remark"] if last else "", daily_date=last["date"] if last else "",
                               flags=["DAILY_NEW"], age_days=None,
                               daily_history=[f"{d['date']}: {d['status'] or '-'} - {d['remark'] or '-'}" for d in hist[-5:]]))

    out = dict(branch=a.branch, today=today.isoformat(), day_sheet=day_sheet, previous_day=previous_day, crm_as_of=as_of.isoformat(), source=source,
               daily_last_date=max((d["date"] for d in daily), default=None),
               counts=dict(Counter(f.split(":")[0] for t in tickets + daily_only for f in t["flags"])),
               tickets_total=len(tickets), daily_only_total=len(daily_only), warnings=warnings,
               tickets=tickets + daily_only)
    txt = json.dumps(out, ensure_ascii=False, indent=1, default=str)
    if a.out: open(a.out, "w", encoding="utf-8").write(txt)
    else: sys.stdout.write(txt)
    if day_sheet: print(f"# day sheet {day_sheet['date']}: {day_sheet['counts']}; previous day {previous_day['date'] if previous_day else '-'} unfinished {len(previous_day['unfinished']) if previous_day else 0}", file=sys.stderr)
    print(f"\n# {len(tickets)} CRM tickets, {len(daily_only)} daily-only, flags {out['counts']}", file=sys.stderr)


if __name__ == "__main__":
    main()
