// Pure validation rules. Claude PROPOSES, this code DECIDES what reaches memory.
// No I/O here, so every rule is unit-tested in test/validator.test.ts.

export const BRANCH_RE = /^[A-Z]{3}$/;
export const TICKET_RE = /^20\d\d-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-TKT-\d{4,6}$/;

export const STATUSES = [
  "Open", "Progress", "Part Pending", "Ok", "Not Ok", "Waiting Customer",
  "Waiting Quotation", "Closed", "Transferred", "Unknown",
] as const;
export const VERDICTS = ["clear", "vague", "contradicts", "no_answer", "ask_engineer", "wrong_branch"] as const;
export const OWNERS = [
  "Engineer", "Coordinator", "Spares", "Purchase", "Electronic dept", "Motor dept",
  "Customer", "Vendor", "Accounts", "Management", "Other branch", "Unknown",
] as const;

/** One plain category per ticket for the management report, taken from the coordinator's answer. */
export const REMARK_STATUSES = [
  "Closed", "Work in progress", "Part pending", "Engineer to assign", "Quotation pending",
  "Waiting for customer", "Hold", "Other",
] as const;

export type Status = (typeof STATUSES)[number];
export type Verdict = (typeof VERDICTS)[number];

export interface Proposal {
  branch: string;
  ticket_id: string;
  answer_id?: number | null;
  verdict: string;
  status?: string | null;
  owner?: string | null;
  owner_name?: string | null;
  pending_item?: string | null;
  promised_date?: string | null;   // YYYY-MM-DD
  /** the ONE remark the report shows for this ticket: why it is open and when it closes, from his answer */
  confirmed_remark?: string | null;
  /** the category the report's "Coordinator status" column shows, from his answer (REMARK_STATUSES) */
  remark_status?: string | null;
  machines_total?: number | null;  // machines on this ticket (quantity)
  machines_done?: number | null;   // machines finished, as he said
  quote?: string | null;           // exact words from the answer that support the facts
  summary: string;
  next_action: string;
  next_follow_up?: string | null;  // YYYY-MM-DD
}

export interface Context {
  branch: string;                  // the branch this call is bound to
  ticketExists: boolean;           // ticket is in THIS branch's memory
  answerText?: string | null;      // confirmed transcript the proposal is about
  answerTicketId?: string | null;  // ticket the answer row is bound to
  answerDate?: string | null;      // YYYY-MM-DD
  today: string;                   // YYYY-MM-DD (IST)
}

export interface Result { ok: boolean; errors: string[] }

export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function ticketIdsIn(text: string): string[] {
  return text.match(/20\d\d-[A-Za-z]{3}-TKT-\d+/g) ?? [];
}

export function validateProposal(p: Proposal, c: Context): Result {
  const e: string[] = [];

  // 1. Isolation: the call must be about this branch and a ticket this branch owns.
  if (p.branch !== c.branch) e.push(`branch '${p.branch}' does not match this memory (${c.branch})`);
  if (!TICKET_RE.test(p.ticket_id)) e.push(`ticket_id '${p.ticket_id}' is not a valid CRM ID`);
  if (!c.ticketExists) e.push(`ticket ${p.ticket_id} is not in ${c.branch} memory`);

  // 2. Fixed lists only.
  if (!(VERDICTS as readonly string[]).includes(p.verdict)) e.push(`verdict must be one of ${VERDICTS.join(", ")}`);
  if (p.status && !(STATUSES as readonly string[]).includes(p.status)) e.push(`status must be one of ${STATUSES.join(", ")}`);
  if (p.owner && !(OWNERS as readonly string[]).includes(p.owner)) e.push(`owner must be one of ${OWNERS.join(", ")}`);

  // 3. Answer binding: an answer can only update the ticket whose row it was given in.
  if (p.answer_id != null) {
    if (c.answerText == null) e.push(`answer ${p.answer_id} not found or not confirmed`);
    else if (c.answerTicketId !== p.ticket_id)
      e.push(`answer ${p.answer_id} belongs to ${c.answerTicketId}, not ${p.ticket_id}`);
  }

  // 4. Facts need a quote that really is in the answer.
  if (p.remark_status && !(REMARK_STATUSES as readonly string[]).includes(p.remark_status))
    e.push(`remark_status must be one of ${REMARK_STATUSES.join(", ")}`);
  const factual = !!(p.owner || p.owner_name || p.pending_item || p.promised_date || p.confirmed_remark || p.remark_status ||
    p.machines_total != null || p.machines_done != null || (p.status && p.status !== "Unknown"));
  if (p.verdict === "clear" || (factual && p.answer_id != null)) {
    if (!p.quote || !p.quote.trim()) e.push("a quote from the answer is required for these facts");
    else if (c.answerText == null) e.push("facts need an answer_id to quote from");
    else if (!normalize(c.answerText).includes(normalize(p.quote)))
      e.push("quote is not found in the answer text");
  }
  if (factual && p.answer_id == null && p.verdict !== "no_answer")
    e.push("facts (status/owner/pending/date) can only be set from a confirmed answer");
  if (factual && p.answer_id == null && p.verdict === "no_answer" && (p.confirmed_remark || p.remark_status || p.machines_done != null || p.machines_total != null))
    e.push("a confirmed remark or machine count needs the coordinator's answer");

  // 4b. The confirmed remark: one short line, about this ticket only. Machine counts must make sense.
  if (p.confirmed_remark != null) {
    const r = p.confirmed_remark.trim();
    if (r.length < 8 || r.length > 200) e.push("confirmed_remark must be 8-200 characters");
    const other = ticketIdsIn(r).filter((t) => t !== p.ticket_id);
    if (other.length) e.push(`confirmed_remark mentions other tickets: ${other.join(", ")}`);
  }
  for (const [k, v] of [["machines_total", p.machines_total], ["machines_done", p.machines_done]] as const) {
    if (v != null && (!Number.isInteger(v) || v < 0 || v > 500)) e.push(`${k} must be a whole number 0-500`);
  }
  if (p.machines_total != null && p.machines_done != null && p.machines_done > p.machines_total)
    e.push("machines_done cannot be more than machines_total");

  // 5. Dates.
  if (p.promised_date) {
    if (!isIsoDate(p.promised_date)) e.push("promised_date must be YYYY-MM-DD");
    else if (c.answerDate && p.promised_date < c.answerDate) e.push("promised_date is before the answer date");
  }
  if (p.next_follow_up) {
    if (!isIsoDate(p.next_follow_up)) e.push("next_follow_up must be YYYY-MM-DD");
    else if (p.next_follow_up < c.today) e.push("next_follow_up is in the past");
  }

  // 6. Summary must stay about this ticket and stay short.
  if (!p.summary || p.summary.length > 500) e.push("summary is required and must be under 500 characters");
  const others = ticketIdsIn(p.summary ?? "").filter((t) => t !== p.ticket_id);
  if (others.length) e.push(`summary mentions other tickets: ${others.join(", ")}`);
  if (p.promised_date && p.summary && !p.summary.includes(p.promised_date) && isIsoDate(p.promised_date)) {
    // allow human formats too, but warn the agent to keep fields and summary in step
    const dd = p.promised_date.slice(8, 10);
    if (!p.summary.includes(dd)) e.push("summary does not mention the promised date");
  }
  if (!p.next_action || p.next_action.length > 200) e.push("next_action is required (under 200 characters)");

  return { ok: e.length === 0, errors: e };
}

export interface QuestionIn {
  ticket_id: string; question: string; evidence?: string; kind?: string;
  /** Weekly rows: the remark the agent drafted from the sheet; he ticks it as correct or edits it */
  prefill?: string | null;
}

export function validateQuestions(
  qs: QuestionIn[],
  opts: { branch: string; existing: Set<string>; askedToday: number; cap: number; triesByTicket: Map<string, number>; maxTries: number;
    /** tickets already asked today: a follow-up on them does not use the daily cap */ askedTodayTickets?: Set<string> },
): { accepted: QuestionIn[]; rejected: { q: QuestionIn; reason: string }[] } {
  const accepted: QuestionIn[] = [];
  const rejected: { q: QuestionIn; reason: string }[] = [];
  const seen = new Set<string>();
  let room = Math.max(0, opts.cap - opts.askedToday);
  for (const q of qs) {
    let reason = "";
    const followUp = !!opts.askedTodayTickets?.has(q.ticket_id);
    if (!TICKET_RE.test(q.ticket_id)) reason = "invalid ticket id";
    else if (!opts.existing.has(q.ticket_id)) reason = `not in ${opts.branch} memory`;
    else if (seen.has(q.ticket_id)) reason = "duplicate ticket in this batch";
    else if (!q.question || q.question.length < 15 || q.question.length > 600) reason = "question must be 15-600 characters";
    else if (ticketIdsIn(q.question).some((t) => t !== q.ticket_id)) reason = "question mentions another ticket";
    else if (q.prefill != null && (String(q.prefill).trim().length < 8 || String(q.prefill).length > 300)) reason = "prefill must be 8-300 characters";
    else if (q.prefill != null && ticketIdsIn(String(q.prefill)).some((t) => t !== q.ticket_id)) reason = "prefill mentions another ticket";
    else if ((opts.triesByTicket.get(q.ticket_id) ?? 0) >= opts.maxTries) reason = "max tries reached - escalate instead";
    else if (!followUp && room <= 0) reason = `daily cap of ${opts.cap} reached`;
    if (reason) rejected.push({ q, reason });
    else { accepted.push(q); seen.add(q.ticket_id); if (!followUp) room--; }
  }
  return { accepted, rejected };
}

// ---------- playbook (the agent's own lessons per branch) ----------

export const PLAYBOOK_CATEGORIES = [
  "coordinator_habit", "phrase_meaning", "pattern", "process", "question_style", "other",
] as const;
export const PLAYBOOK_MAX_NOTES = 60;

// Lessons are general. Ticket facts belong in ticket memory, behind the quote rule.
export function validatePlaybookNote(n: { category: string; note: string }, count: number, replacing: boolean): Result {
  const e: string[] = [];
  if (!(PLAYBOOK_CATEGORIES as readonly string[]).includes(n.category)) e.push(`category must be one of ${PLAYBOOK_CATEGORIES.join(", ")}`);
  const note = (n.note ?? "").trim();
  if (note.length < 15 || note.length > 300) e.push("note must be 15-300 characters");
  if (ticketIdsIn(note).length) e.push("playbook notes must be general: no ticket ids (ticket facts go through propose_update)");
  if (!replacing && count >= PLAYBOOK_MAX_NOTES) e.push(`playbook is full (${PLAYBOOK_MAX_NOTES} notes): replace or merge an existing note with replaces_id`);
  return { ok: e.length === 0, errors: e };
}

// ---------- ticket workspace (unconfirmed, in-progress conversation state) ----------

export const WS_STATUSES = ["asking", "clarifying", "awaiting_yes", "paused"] as const;
export const WS_SLOTS = ["what", "who", "when"] as const;
export const WS_TTL_DAYS = 3;

export interface WorkspaceIn {
  ticket_id: string;
  status: string;
  slots?: Record<string, { value?: string | null; message_ids?: number[] }>;
  open_issues?: string | null;
  next_move?: string | null;
  question_id?: number | null;
}

// A draft is never a fact, but every value in it must still point at the coordinator's own messages.
export function validateWorkspace(w: WorkspaceIn, c: { branch: string; ticketExists: boolean }): Result {
  const e: string[] = [];
  if (!TICKET_RE.test(w.ticket_id ?? "")) e.push(`ticket_id '${w.ticket_id}' is not a valid CRM ID`);
  else if (!c.ticketExists) e.push(`ticket ${w.ticket_id} is not an active ticket in ${c.branch} memory`);
  if (!(WS_STATUSES as readonly string[]).includes(w.status)) e.push(`status must be one of ${WS_STATUSES.join(", ")} (or drop)`);
  for (const [k, s] of Object.entries(w.slots ?? {})) {
    if (!(WS_SLOTS as readonly string[]).includes(k)) { e.push(`slot '${k}' must be one of ${WS_SLOTS.join(", ")}`); continue; }
    const v = (s?.value ?? "").trim();
    if (v.length > 200) e.push(`slot '${k}' must be under 200 characters`);
    const ids = s?.message_ids ?? [];
    if (!Array.isArray(ids) || ids.length > 20 || ids.some((i) => !Number.isInteger(i))) e.push(`slot '${k}' message_ids must be up to 20 integers`);
    else if (v && !ids.length) e.push(`slot '${k}' needs the coordinator message ids it came from`);
  }
  if ((w.open_issues ?? "").length > 300) e.push("open_issues must be under 300 characters");
  if ((w.next_move ?? "").length > 200) e.push("next_move must be under 200 characters");
  const others = ticketIdsIn(`${w.open_issues ?? ""} ${w.next_move ?? ""} ${Object.values(w.slots ?? {}).map((s) => s?.value ?? "").join(" ")}`)
    .filter((t) => t !== w.ticket_id);
  if (others.length) e.push(`workspace mentions other tickets: ${others.join(", ")}`);
  return { ok: e.length === 0, errors: e };
}

// ---------- people registry (who "Alex" or "Rocky" is) ----------

export const PERSON_ROLES = [
  "Engineer", "Coordinator", "Spares", "Purchase", "Electronic dept", "Motor dept",
  "Customer contact", "Vendor", "Accounts", "Management", "Other branch", "Other",
] as const;

export interface PersonIn {
  name: string; role: string; aliases?: string[]; note?: string | null;
  answer_id?: number | null; quote?: string | null;
}

// Agent proposals need an exact quote from a confirmed answer that mentions the person.
// Admin entries are trusted and skip the quote.
export function validatePerson(p: PersonIn, c: { fromAdmin: boolean; answerText?: string | null }): Result {
  const e: string[] = [];
  const name = (p.name ?? "").trim();
  if (name.length < 2 || name.length > 60 || !/^[\p{L}\p{M}][\p{L}\p{M}\s.'-]*$/u.test(name)) e.push("name must be 2-60 letters");
  if (!(PERSON_ROLES as readonly string[]).includes(p.role)) e.push(`role must be one of ${PERSON_ROLES.join(", ")}`);
  const aliases = p.aliases ?? [];
  if (aliases.length > 5 || aliases.some((a) => a.trim().length < 2 || a.length > 40)) e.push("at most 5 aliases, each 2-40 characters");
  if (p.note && p.note.length > 200) e.push("note must be under 200 characters");
  if (ticketIdsIn(`${p.note ?? ""}`).length) e.push("person notes must not contain ticket ids");
  if (!c.fromAdmin) {
    if (p.answer_id == null || c.answerText == null) e.push("a person can only be added from a confirmed answer (answer_id)");
    else if (!p.quote || !normalize(c.answerText).includes(normalize(p.quote))) e.push("quote is not found in the answer text");
    else if (![name, ...aliases].some((n) => n.trim() && normalize(p.quote!).includes(normalize(n))))
      e.push("the quote must contain the person's name");
  }
  return { ok: e.length === 0, errors: e };
}

export interface TicketIn {
  ticket_id: string; stage?: string; created?: string; age_days?: number; assigned?: string;
  company?: string; city?: string; machine?: string; complaint?: string; crm_remark?: string;
  daily_status?: string; daily_remark?: string; daily_date?: string; flags?: string[]; branch_hint?: string;
  quantity?: number | null; daily_story?: string[]; last_seen_on_sheet?: string | null;
}

export function validateTicketRow(t: TicketIn, branch: string): string | null {
  if (!TICKET_RE.test(t.ticket_id)) return "invalid ticket id";
  if (t.branch_hint && t.branch_hint !== branch) return `row is for branch ${t.branch_hint}`;
  if (t.age_days != null && (t.age_days < 0 || t.age_days > 5000)) return "age out of range";
  return null;
}
