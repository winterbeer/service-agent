// Weekly management report: pure rules (no I/O), unit-tested in test/weekly.test.ts.
// Colour and order are decided here by code, never by the agent.

export type Colour = "green" | "yellow" | "orange" | "red";
export const COLOURS: Colour[] = ["green", "yellow", "orange", "red"];

/** CRM stages that mean "open", in the order the report shows them. Anything else not Closed comes after. */
export const STAGE_ORDER = ["Open", "Progress", "Part Pending", "Pending For Quotation Approval", "Not Ok", "Ok"];

export interface TicketRow {
  ticket_id: string; stage?: string | null; created?: string | null; age_days?: number | null;
  company?: string | null; machine?: string | null; assigned?: string | null;
  promised_date?: string | null; confirmed_remark?: string | null; confirmed_at?: string | null;
  remark_stale?: number | null; stale_reason?: string | null; flags?: string | null;
  machines_total?: number | null; machines_done?: number | null; quantity?: number | null;
  daily_status?: string | null; daily_remark?: string | null; crm_remark?: string | null;
  last_seen_on_sheet?: string | null; promise_changes?: number | null; summary?: string | null;
  owner?: string | null; owner_name?: string | null; pending_item?: string | null; remark_status?: string | null;
  daily_date?: string | null; last_answer?: string | null;
}

export interface ReportTicket {
  ticket_id: string; company: string; machine: string; engineer: string; stage: string; age_days: number | null;
  remark: string | null; promised_date: string | null; days_to_close: number | null; colour: Colour; why: string;
  machines: string | null; note: string | null; promise_changes: number;
  waiting_on: string | null;      // who the ticket is waiting on, from his answer (e.g. "Customer")
  remark_status: string | null;   // his answer as one plain category (Closed, Part pending, Engineer to assign, ...)
  his_words: string | null;       // his last answer, verbatim
  sheet: string | null;           // latest daily sheet line: date, status, remark
  crm_remark: string | null;   // engineer remark in CRM
  pending: string | null;         // what is pending and with whom, from his answer
  in_crm_open: boolean;        // still open in CRM
  close_note: string;             // "in 3 days" / "today" / "passed 2 days ago" / "no date"
}

/** The coordinator-status groups, in the order management reads them. */
export const STATUS_ORDER = ["Closed", "Work in progress", "Part pending", "Engineer to assign", "Quotation pending",
  "Waiting for customer", "Hold", "Other", "Not answered"];

const DAY = 86_400_000;
const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY);

/** The questioning window: opens Saturday 09:30 IST, closes Tuesday 19:00 IST. */
const IST = 330 * 60_000;
/** Next Saturday 09:30 IST strictly after `now` (ISO, UTC). */
export function nextRoundIST(now: number): string {
  const ist = new Date(now + IST);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 9, 30) - IST);
  let add = (6 - ist.getUTCDay() + 7) % 7;
  if (add === 0 && d.getTime() <= now) add = 7;
  return new Date(d.getTime() + add * DAY).toISOString();
}
/** The coming Tuesday 19:00 IST strictly after `now` (ISO, UTC): when his window closes. */
export function nextCloseIST(now: number): string {
  const ist = new Date(now + IST);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 19, 0) - IST);
  let add = (2 - ist.getUTCDay() + 7) % 7;
  if (add === 0 && d.getTime() <= now) add = 7;
  return new Date(d.getTime() + add * DAY).toISOString();
}
/** "Sat 12 Dec, 9:30 am" in IST, for his page. */
export function istLabel(iso: string): string {
  const t = new Date(Date.parse(iso) + IST);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][t.getUTCDay()];
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][t.getUTCMonth()];
  const h = t.getUTCHours(), m = t.getUTCMinutes();
  return `${day} ${t.getUTCDate()} ${mon}, ${((h + 11) % 12) + 1}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? "am" : "pm"}`;
}

/** A ticket only counts as open in CRM when its stage is a real CRM stage that is not Closed. */
export function isCRMOpen(stage: string | null | undefined): boolean {
  const s = (stage ?? "").trim();
  if (!s || /^closed$/i.test(s) || /^unknown$/i.test(s)) return false;
  return !/not in crm|on daily report/i.test(s);
}

/**
 * Green: closes within 3 days. Yellow: 4-7 days. Orange: 8-30 days.
 * Red: more than 30 days, no close date, date already passed, or the remark is not confirmed / needs re-confirmation.
 */
export function colourFor(t: TicketRow, reportDate: string): { colour: Colour; why: string; days_to_close: number | null } {
  const confirmed = !!(t.confirmed_remark && t.confirmed_remark.trim());
  if (!confirmed) return { colour: "red", why: "no confirmed remark", days_to_close: null };
  if (Number(t.remark_stale ?? 0)) return { colour: "red", why: "remark needs re-confirmation", days_to_close: null };
  if (!isDate(t.promised_date)) {
    // he answered, just without a date: say who it waits on, so the report does not read as "nobody is on it"
    const w = waitingOn(t);
    return { colour: "red", why: w ? `no close date, waiting on ${w.toLowerCase()}` : "no close date", days_to_close: null };
  }
  const d = daysBetween(reportDate, t.promised_date);
  if (d < 0) return { colour: "red", why: `close date passed ${-d} day${d === -1 ? "" : "s"} ago`, days_to_close: d };
  if (d <= 3) return { colour: "green", why: d === 0 ? "closes today" : `closes in ${d} day${d === 1 ? "" : "s"}`, days_to_close: d };
  if (d <= 7) return { colour: "yellow", why: `closes in ${d} days`, days_to_close: d };
  if (d <= 30) return { colour: "orange", why: `closes in ${d} days`, days_to_close: d };
  return { colour: "red", why: `closes in ${d} days (more than 30)`, days_to_close: d };
}

/** Who the ticket waits on, from a confirmed answer (owner category). Unknown / empty -> null. */
export function waitingOn(t: TicketRow): string | null {
  const o = (t.owner ?? "").trim();
  return o && !/^unknown$/i.test(o) ? o : null;
}

export function ageOf(t: TicketRow, reportDate: string): number | null {
  if (isDate(t.created)) return Math.max(0, daysBetween(t.created, reportDate));
  return t.age_days == null ? null : Number(t.age_days);
}

function flagsOf(t: TicketRow): string[] {
  try { const f = JSON.parse(String(t.flags ?? "[]")); return Array.isArray(f) ? f.map(String) : []; } catch { return []; }
}

export function reportTicket(t: TicketRow, reportDate: string): ReportTicket {
  const c = colourFor(t, reportDate);
  const total = t.machines_total ?? (t.quantity && t.quantity > 1 ? t.quantity : null);
  const notes: string[] = [];
  if (Number(t.remark_stale ?? 0) && t.stale_reason) notes.push(`Changed since confirmed: ${t.stale_reason}`);
  if (!t.confirmed_remark) {
    const sheet = [t.daily_status, t.daily_remark].filter(Boolean).join(" - ");
    if (sheet) notes.push(`Daily sheet: ${sheet}`);
    if (t.crm_remark) notes.push(`CRM: ${t.crm_remark}`);
  }
  if (flagsOf(t).includes("DROPPED_FROM_SHEET")) notes.push("Stopped appearing on the daily sheet while still open");
  return {
    ticket_id: t.ticket_id, company: t.company ?? "", machine: t.machine ?? "", engineer: t.assigned ?? "",
    stage: t.stage ?? "", age_days: ageOf(t, reportDate),
    remark: t.confirmed_remark ?? null, promised_date: isDate(t.promised_date) ? t.promised_date : null,
    days_to_close: c.days_to_close, colour: c.colour, why: c.why,
    machines: total ? `${t.machines_done ?? "?"} of ${total} done` : null,
    note: notes.length ? notes.join(" · ").slice(0, 400) : null,
    promise_changes: Number(t.promise_changes ?? 0),
    waiting_on: t.confirmed_remark ? waitingOn(t) : null,
    remark_status: t.remark_status ?? null,
    his_words: t.last_answer ? String(t.last_answer).slice(0, 400) : null,
    sheet: (t.daily_status || t.daily_remark) ? [t.daily_date ?? "", [t.daily_status, t.daily_remark].filter(Boolean).join(" - ")].filter(Boolean).join(": ").slice(0, 300) : null,
    crm_remark: t.crm_remark ? String(t.crm_remark).slice(0, 300) : null,
    pending: [t.pending_item, t.owner_name ? `with ${t.owner_name}` : null].filter(Boolean).join(" ") || null,
    in_crm_open: isCRMOpen(t.stage),
    close_note: !isDate(t.promised_date) ? "no date" : ((d) => d < 0 ? `passed ${-d} day${d === -1 ? "" : "s"} ago` : d === 0 ? "today" : `in ${d} day${d === 1 ? "" : "s"}`)(daysBetween(reportDate, t.promised_date)),
  };
}

export function stageRank(stage: string): number {
  const i = STAGE_ORDER.findIndex((s) => s.toLowerCase() === stage.toLowerCase());
  return i < 0 ? STAGE_ORDER.length : i;
}

export interface WeeklyInputs {
  reportDate: string;               // the day the report is sent, YYYY-MM-DD (IST)
  tickets: TicketRow[];             // active (not archived) tickets in memory
  closed: { ticket_id: string; age_days: number | null }[];      // closed in CRM since the last weekly report
  lastWeek: { tickets: ReportTicket[] } | null;                   // last weekly report as sent
  coordinator: { asked: number; answered: number; follow_ups: number; median_answer_minutes: number | null };
  sheet?: { visit_lines?: number; status_filled?: number; remark_filled?: number; vague_remarks?: number } | null;
}

export function buildWeekly(i: WeeklyInputs) {
  const open = i.tickets.filter((t) => isCRMOpen(t.stage)).map((t) => reportTicket(t, i.reportDate));
  const mismatch = i.tickets.filter((t) => !isCRMOpen(t.stage)).map((t) => reportTicket(t, i.reportDate));
  open.sort((a, b) => stageRank(a.stage) - stageRank(b.stage) || a.stage.localeCompare(b.stage) || (b.age_days ?? -1) - (a.age_days ?? -1));
  const stages: { stage: string; tickets: ReportTicket[] }[] = [];
  for (const t of open) {
    const g = stages[stages.length - 1];
    if (g && g.stage === t.stage) g.tickets.push(t); else stages.push({ stage: t.stage, tickets: [t] });
  }
  const zero = () => ({ green: 0, yellow: 0, orange: 0, red: 0 } as Record<Colour, number>);
  const by_colour = zero();
  const by_stage: Record<string, Record<Colour, number> & { total: number }> = {};
  for (const t of open) {
    by_colour[t.colour]++;
    const s = (by_stage[t.stage] ??= { ...zero(), total: 0 });
    s[t.colour]++; s.total++;
  }
  const ages = open.map((t) => t.age_days).filter((a): a is number => a != null);
  const aging = { d0_7: ages.filter((a) => a <= 7).length, d8_30: ages.filter((a) => a > 7 && a <= 30).length,
    d31_90: ages.filter((a) => a > 30 && a <= 90).length, d90_plus: ages.filter((a) => a > 90).length };
  const oldest = open.reduce<ReportTicket | null>((m, t) => (t.age_days ?? -1) > (m?.age_days ?? -1) ? t : m, null);
  const closedAges = i.closed.map((c) => c.age_days).filter((a): a is number => a != null);

  // promises: close dates given in last week's report that fell due by today
  const openIds = new Set(i.tickets.filter((t) => isCRMOpen(t.stage)).map((t) => t.ticket_id));
  const due = (i.lastWeek?.tickets ?? []).filter((t) => t.promised_date && t.promised_date <= i.reportDate);
  const kept = due.filter((t) => !openIds.has(t.ticket_id)).length;

  const confirmed = open.filter((t) => t.remark && !/re-confirmation|no confirmed/.test(t.why)).length;
  const metrics = {
    report_date: i.reportDate,
    open_total: open.length, by_stage, by_colour, aging,
    oldest: oldest ? { ticket_id: oldest.ticket_id, company: oldest.company, age_days: oldest.age_days } : null,
    closed_this_week: i.closed.length,
    avg_age_at_close: closedAges.length ? Math.round(closedAges.reduce((a, b) => a + b, 0) / closedAges.length) : null,
    promises_due: due.length, promises_kept: kept,
    promise_kept_pct: due.length ? Math.round((kept / due.length) * 100) : null,
    slipped_twice: open.filter((t) => t.promise_changes >= 2).length,
    confirmed_pct: open.length ? Math.round((confirmed / open.length) * 100) : null,
    waiting_on_customer: open.filter((t) => t.waiting_on === "Customer").length,
    by_remark_status: [...open, ...mismatch].reduce((m, t) => { const k = t.remark_status ?? "Not answered"; m[k] = (m[k] ?? 0) + 1; return m; }, {} as Record<string, number>),
    ok_not_closed: open.filter((t) => /^ok$/i.test(t.stage)).length,
    dropped_from_sheet: i.tickets.filter((t) => isCRMOpen(t.stage) && flagsOf(t).includes("DROPPED_FROM_SHEET")).length,
    sheet_vs_crm_mismatch: mismatch.length,
    coordinator: i.coordinator,
    sheet: i.sheet ?? null,
  };
  // ---- by coordinator status: every ticket (open in CRM or not), grouped by what he said ----
  const all = [...open, ...mismatch];
  const statusOf = (t: ReportTicket) => t.remark_status ?? "Not answered";
  const groups = STATUS_ORDER.concat([...new Set(all.map(statusOf))].filter((x) => !STATUS_ORDER.includes(x)))
    .map((st) => ({ status: st, tickets: all.filter((t) => statusOf(t) === st).sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1)) }))
    .filter((g) => g.tickets.length);
  const nowById = new Map(all.map((t) => [t.ticket_id, t]));
  // a promise is kept when the ticket is closed in CRM or he now says it is closed
  const keptNow = (id: string) => !openIds.has(id) || nowById.get(id)?.remark_status === "Closed";
  const soon = (t: ReportTicket) => statusOf(t) !== "Closed" && t.days_to_close != null && t.days_to_close >= 0 && t.days_to_close <= 7;
  const by_rs: Record<string, { tickets: number; closing7: number; promises_due: number; promises_kept: number; confirmed: number; oldest: number | null }> = {};
  for (const g of groups) by_rs[g.status] = { tickets: g.tickets.length, closing7: g.tickets.filter(soon).length, promises_due: 0, promises_kept: 0,
    confirmed: g.tickets.filter((t) => t.remark && !/re-confirmation/.test(t.why)).length, oldest: g.tickets[0]?.age_days ?? null };
  for (const t of due) {   // grouped by the status he gave when he made the promise
    const st = t.remark_status ?? "Not answered";
    const r = (by_rs[st] ??= { tickets: 0, closing7: 0, promises_due: 0, promises_kept: 0, confirmed: 0, oldest: null });
    r.promises_due++; if (keptNow(t.ticket_id)) r.promises_kept++;
  }
  const rsKept = due.filter((t) => keptNow(t.ticket_id)).length;
  Object.assign(metrics, {
    by_rs, rs_total: all.length, rs_closed: by_rs["Closed"]?.tickets ?? 0, rs_open: all.length - (by_rs["Closed"]?.tickets ?? 0),
    rs_closing7: all.filter(soon).length, rs_promises_due: due.length, rs_promises_kept: rsKept,
    rs_confirmed_pct: all.length ? Math.round((all.filter((t) => t.remark && !/re-confirmation/.test(t.why)).length / all.length) * 100) : null,
  });
  return { stages, mismatch, groups, metrics };
}
