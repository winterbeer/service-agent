// One Durable Object per branch = one private SQLite database per branch.
// The Worker gets the object by name ("DEL", "BLR"...), so a Northtown call can never
// open Bangalore's tables. The object also stores its own code and refuses any
// call made with a different branch (defence in depth).

import { DurableObject } from "cloudflare:workers";
import { buildWeekly, nextRoundIST, istLabel, type ReportTicket } from "./weekly";
import {
  validateProposal, validateQuestions, validateTicketRow, validatePlaybookNote, validatePerson, validateWorkspace, normalize,
  WS_TTL_DAYS, type Proposal, type QuestionIn, type TicketIn, type PersonIn, type WorkspaceIn,
} from "./validator";

type Row = Record<string, SqlStorageValue>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  stage TEXT, stage_source TEXT, created TEXT, age_days INTEGER, assigned TEXT,
  company TEXT, city TEXT, machine TEXT, complaint TEXT, crm_remark TEXT,
  daily_status TEXT, daily_remark TEXT, daily_date TEXT, flags TEXT DEFAULT '[]',
  belief_status TEXT, owner TEXT, owner_name TEXT, pending_item TEXT, promised_date TEXT,
  tries INTEGER DEFAULT 0, last_verdict TEXT, next_action TEXT, next_follow_up TEXT,
  summary TEXT, escalated INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, run_date TEXT NOT NULL,
  kind TEXT, question TEXT NOT NULL, evidence TEXT, status TEXT DEFAULT 'open', created_at TEXT
);
CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, question_id INTEGER NOT NULL, ticket_id TEXT NOT NULL,
  raw_transcript TEXT, final_text TEXT NOT NULL, answer_kind TEXT DEFAULT 'answer',
  answered_at TEXT, answer_date TEXT, processed INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, ticket_id TEXT, type TEXT, actor TEXT, text TEXT, meta TEXT
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, ticket_id TEXT, proposal TEXT, errors TEXT, resolved INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_date TEXT, mode TEXT, ts TEXT, notes TEXT, stats TEXT, decisions TEXT
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, report_date TEXT, markdown TEXT, status TEXT DEFAULT 'draft',
  created_at TEXT, approved_at TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (snap_date TEXT PRIMARY KEY, data TEXT);
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, name_norm TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
  aliases TEXT DEFAULT '[]', note TEXT, source TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS workspaces (
  ticket_id TEXT PRIMARY KEY, question_id INTEGER, status TEXT NOT NULL, slots TEXT DEFAULT '{}',
  open_issues TEXT, next_move TEXT, updated_at TEXT, expires_at TEXT
);
CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, role TEXT NOT NULL, text TEXT NOT NULL, ticket_id TEXT, via TEXT, raw TEXT
);
CREATE TABLE IF NOT EXISTS playbook (
  id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, note TEXT NOT NULL, run_date TEXT, created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS weekly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, week_end TEXT NOT NULL, created_at TEXT, note TEXT, data TEXT, metrics TEXT, status TEXT DEFAULT 'sent'
);
CREATE INDEX IF NOT EXISTS q_ticket ON questions(ticket_id);
CREATE INDEX IF NOT EXISTS a_ticket ON answers(ticket_id);
CREATE INDEX IF NOT EXISTS e_ticket ON events(ticket_id);
`;

export class BranchMemory extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after the first release; SQLite has no ADD COLUMN IF NOT EXISTS. */
  private migrate() {
    const have = new Set(this.sql.exec("PRAGMA table_info(tickets)").toArray().map((r: any) => String(r.name)));
    const add: [string, string][] = [
      ["quantity", "INTEGER"], ["daily_story", "TEXT"], ["last_seen_on_sheet", "TEXT"],
      ["confirmed_remark", "TEXT"], ["confirmed_at", "TEXT"], ["confirmed_answer_id", "INTEGER"],
      ["machines_total", "INTEGER"], ["machines_done", "INTEGER"], ["remark_stale", "INTEGER DEFAULT 0"], ["stale_reason", "TEXT"],
      ["promise_changes", "INTEGER DEFAULT 0"], ["remark_status", "TEXT"],
    ];
    for (const [c, type] of add) if (!have.has(c)) this.sql.exec(`ALTER TABLE tickets ADD COLUMN ${c} ${type}`);
    const qcols = new Set(this.sql.exec("PRAGMA table_info(questions)").toArray().map((r: any) => String(r.name)));
    if (!qcols.has("prefill")) this.sql.exec("ALTER TABLE questions ADD COLUMN prefill TEXT");
  }

  // ---------- helpers ----------
  private now(): string { return new Date().toISOString(); }
  private rows(q: string, ...b: SqlStorageValue[]): Row[] { return this.sql.exec(q, ...b).toArray() as Row[]; }
  private one(q: string, ...b: SqlStorageValue[]): Row | null { return this.rows(q, ...b)[0] ?? null; }
  private event(ticket: string | null, type: string, actor: string, text: string, meta: unknown = null) {
    this.sql.exec("INSERT INTO events (ts,ticket_id,type,actor,text,meta) VALUES (?,?,?,?,?,?)",
      this.now(), ticket, type, actor, text, meta == null ? null : JSON.stringify(meta));
  }
  private guard(branch: string) {
    const stored = this.one("SELECT value FROM meta WHERE key='branch'");
    if (!stored) { this.sql.exec("INSERT INTO meta VALUES ('branch', ?)", branch); return; }
    if (stored.value !== branch) throw new Error(`This memory belongs to ${stored.value}, not ${branch}`);
  }
  private snapshotIfNeeded(today: string) {
    if (this.one("SELECT 1 FROM snapshots WHERE snap_date=?", today)) return;
    const data = this.rows("SELECT * FROM tickets");
    this.sql.exec("INSERT INTO snapshots VALUES (?,?)", today, JSON.stringify(data));
    // keep 30 days of snapshots
    this.sql.exec("DELETE FROM snapshots WHERE snap_date < date(?, '-30 days')", today);
  }

  // ---------- tickets ----------
  syncTickets(branch: string, mode: "weekly" | "daily", source: string, today: string, tickets: TicketIn[]) {
    this.guard(branch);
    this.snapshotIfNeeded(today);
    const rejected: { ticket_id: string; reason: string }[] = [];
    let inserted = 0, updated = 0, archived = 0;
    const seen = new Set<string>();
    for (const t of tickets) {
      const bad = validateTicketRow(t, branch);
      if (bad) { rejected.push({ ticket_id: t.ticket_id, reason: bad }); continue; }
      seen.add(t.ticket_id);
      const exists = this.one("SELECT ticket_id, archived, stage, confirmed_at, remark_stale FROM tickets WHERE ticket_id=?", t.ticket_id);
      const story = JSON.stringify((t.daily_story ?? []).slice(-31).map((x) => String(x).slice(0, 300)));
      const qty = Number.isInteger(t.quantity) && t.quantity! > 0 && t.quantity! <= 500 ? t.quantity! : null;
      const seenOn = t.last_seen_on_sheet && /^\d{4}-\d{2}-\d{2}$/.test(t.last_seen_on_sheet) ? t.last_seen_on_sheet : null;
      if (exists && mode === "weekly" && (exists.stage ?? null) !== (t.stage ?? null))
        this.dropWorkspace(t.ticket_id, `stage changed in CRM: ${exists.stage ?? "?"} -> ${t.stage ?? "?"}`);
      const flags = JSON.stringify(t.flags ?? []);
      if (!exists) {
        this.sql.exec(
          `INSERT INTO tickets (ticket_id,stage,stage_source,created,age_days,assigned,company,city,machine,complaint,
            crm_remark,daily_status,daily_remark,daily_date,flags,belief_status,updated_at,daily_story,last_seen_on_sheet,quantity)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          t.ticket_id, t.stage ?? null, source, t.created ?? null, t.age_days ?? null, t.assigned ?? null,
          t.company ?? null, t.city ?? null, t.machine ?? null, t.complaint ?? null, t.crm_remark ?? null,
          t.daily_status ?? null, t.daily_remark ?? null, t.daily_date ?? null, flags, t.stage ?? "Unknown", this.now(), story, seenOn, qty);
        this.event(t.ticket_id, "ticket_added", "sync", `Added from ${source}`, { stage: t.stage });
        inserted++;
      } else {
        // Deterministic fields only. Agent beliefs (owner, promised date...) are never touched here.
        const sets: string[] = ["daily_status=?", "daily_remark=?", "daily_date=?", "flags=?", "updated_at=?", "archived=0",
          "daily_story=?", "last_seen_on_sheet=?", "quantity=COALESCE(?, quantity)"];
        const vals: SqlStorageValue[] = [t.daily_status ?? null, t.daily_remark ?? null, t.daily_date ?? null, flags, this.now(),
          story, seenOn, qty];
        // A confirmed remark goes stale when the sheet shows the ticket again after it was confirmed,
        // or CRM moves the stage: the agent must re-confirm instead of trusting old words.
        if (exists.confirmed_at && !Number(exists.remark_stale)) {
          const confirmedDay = new Date(Date.parse(String(exists.confirmed_at)) + 330 * 60_000).toISOString().slice(0, 10);
          let why: string | null = null;
          if (seenOn && seenOn > confirmedDay) why = `on the sheet again on ${seenOn} after the remark was confirmed (${confirmedDay}): ${t.daily_status || "-"} - ${t.daily_remark || "-"}`;
          else if (mode === "weekly" && (exists.stage ?? null) !== (t.stage ?? null)) why = `CRM stage changed ${exists.stage ?? "?"} -> ${t.stage ?? "?"} after the remark was confirmed`;
          if (why) {
            sets.push("remark_stale=1", "stale_reason=?"); vals.push(why);
            this.event(t.ticket_id, "remark_stale", "sync", why);
          }
        }
        if (mode === "weekly") {
          sets.push("stage=?", "stage_source=?", "age_days=?", "assigned=?", "crm_remark=?", "company=?", "city=?", "machine=?", "complaint=?", "created=?");
          vals.push(t.stage ?? null, source, t.age_days ?? null, t.assigned ?? null, t.crm_remark ?? null,
            t.company ?? null, t.city ?? null, t.machine ?? null, t.complaint ?? null, t.created ?? null);
        }
        this.sql.exec(`UPDATE tickets SET ${sets.join(",")} WHERE ticket_id=?`, ...vals, t.ticket_id);
        updated++;
      }
    }
    if (mode === "weekly") {
      // Not in the latest CRM "not closed" list -> closed in CRM. Archive, keep history.
      for (const r of this.rows("SELECT ticket_id FROM tickets WHERE archived=0")) {
        const id = String(r.ticket_id);
        if (!seen.has(id)) {
          this.sql.exec("UPDATE tickets SET archived=1, belief_status='Closed', stage='Closed', stage_source=?, next_action='Archived: not open in CRM', updated_at=? WHERE ticket_id=?", source, this.now(), id);
          this.sql.exec("UPDATE questions SET status='expired' WHERE ticket_id=? AND status='open'", id);
          this.dropWorkspace(id, "ticket archived");
          this.event(id, "archived", "sync", `Not in open list of ${source} - treated as Closed in CRM`);
          archived++;
        }
      }
    }
    return { inserted, updated, archived, rejected };
  }

  getMemory(branch: string, includeArchived = false) {
    this.guard(branch);
    const tickets = this.rows(
      `SELECT ticket_id,stage,stage_source,age_days,assigned,company,daily_status,daily_remark,daily_date,flags,
              belief_status,owner,owner_name,pending_item,promised_date,tries,last_verdict,next_action,next_follow_up,
              summary,escalated,archived,quantity,last_seen_on_sheet,confirmed_remark,confirmed_at,remark_stale,stale_reason,
              machines_total,machines_done
       FROM tickets ${includeArchived ? "" : "WHERE archived=0"} ORDER BY age_days DESC`);
    const open = this.rows("SELECT id,ticket_id,run_date,kind,question FROM questions WHERE status='open' ORDER BY id");
    const unprocessed = this.one("SELECT COUNT(*) AS n FROM answers WHERE processed=0");
    return { branch, active: tickets.length, tickets, open_questions: open, unprocessed_answers: unprocessed?.n ?? 0,
      workspaces_unconfirmed: this.workspaces(branch) };
  }

  getTicket(branch: string, ticketId: string) {
    this.guard(branch);
    const t = this.one("SELECT * FROM tickets WHERE ticket_id=?", ticketId);
    if (!t) return { error: `ticket ${ticketId} not in ${branch} memory` };
    let story: unknown = [];
    try { story = JSON.parse(String(t.daily_story ?? "[]")); } catch { /* keep empty */ }
    return {
      ticket: { ...t, daily_story: story },
      questions: this.rows("SELECT * FROM questions WHERE ticket_id=? ORDER BY id", ticketId),
      answers: this.rows("SELECT * FROM answers WHERE ticket_id=? ORDER BY id", ticketId),
      history: this.rows("SELECT ts,type,actor,text FROM events WHERE ticket_id=? ORDER BY id DESC LIMIT 40", ticketId),
      workspace_unconfirmed: this.workspaces(branch).find((w: Row) => w.ticket_id === ticketId) ?? null,
    };
  }

  // ---------- questions & answers ----------
  askQuestions(branch: string, runDate: string, qs: QuestionIn[], cap: number, maxTries: number) {
    this.guard(branch);
    this.touchAgent();
    const existing = new Set(this.rows("SELECT ticket_id FROM tickets WHERE archived=0").map((r) => String(r.ticket_id)));
    // the cap counts machines asked today, not questions: follow-up rounds on the same machine are free
    const askedTodayTickets = new Set(this.rows("SELECT DISTINCT ticket_id FROM questions WHERE run_date=?", runDate).map((r) => String(r.ticket_id)));
    const askedToday = askedTodayTickets.size;
    const tries = new Map(this.rows("SELECT ticket_id,tries FROM tickets").map((r) => [String(r.ticket_id), Number(r.tries ?? 0)]));
    const { accepted, rejected } = validateQuestions(qs, { branch, existing, askedToday, cap, triesByTicket: tries, maxTries, askedTodayTickets });
    const ids: number[] = [];
    for (const q of accepted) {
      // a new question replaces any older open question on the same ticket
      this.sql.exec("UPDATE questions SET status='expired' WHERE ticket_id=? AND status='open'", q.ticket_id);
      const r = this.one(
        "INSERT INTO questions (ticket_id,run_date,kind,question,evidence,status,created_at,prefill) VALUES (?,?,?,?,?, 'open', ?, ?) RETURNING id",
        q.ticket_id, runDate, q.kind ?? "new", q.question, q.evidence ?? null, this.now(), q.prefill ? String(q.prefill).trim() : null);
      ids.push(Number(r?.id));
      this.event(q.ticket_id, "question", "agent", q.question, { kind: q.kind, evidence: q.evidence });
    }
    return { accepted: accepted.length, question_ids: ids, rejected };
  }

  openQuestions(branch: string) {
    this.guard(branch);
    return this.rows(
      `SELECT q.id, q.ticket_id, q.question, q.evidence, q.run_date, t.company, t.machine, t.age_days, t.stage
       FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id
       WHERE q.status='open' ORDER BY q.run_date, q.id`);
  }

  submitAnswer(branch: string, questionId: number, raw: string | null, finalText: string, kind: string, today: string) {
    this.guard(branch);
    const q = this.one("SELECT id, ticket_id, status FROM questions WHERE id=?", questionId);
    if (!q) return { ok: false, error: "question not found in this branch" };
    if (q.status !== "open") return { ok: false, error: "question is no longer open" };
    const text = (finalText ?? "").trim();
    if (kind !== "ask_engineer" && text.length < 2) return { ok: false, error: "answer is empty" };
    if (text.length > 4000) return { ok: false, error: "answer too long" };
    const r = this.one(
      "INSERT INTO answers (question_id,ticket_id,raw_transcript,final_text,answer_kind,answered_at,answer_date) VALUES (?,?,?,?,?,?,?) RETURNING id",
      questionId, q.ticket_id, raw, text || "(asked engineer)", kind, this.now(), today);
    this.sql.exec("UPDATE questions SET status='answered' WHERE id=?", questionId);
    this.event(String(q.ticket_id), "answer", "coordinator", text || "(asked engineer)", { raw, kind, answer_id: r?.id });
    return { ok: true, answer_id: Number(r?.id), ticket_id: q.ticket_id };
  }

  // ---------- live chat: a Claude session is the brain behind the coordinator's page ----------
  // chat_wait parks here; a coordinator message wakes it immediately (same object instance handles both requests).
  private waiters = new Set<() => void>();
  /** chat_wait calls in progress: 0 while Claude is writing a reply (shown as "typing" on his page). */
  private inWait = 0;
  /** speed of his page, measured by the page itself (kept in memory, saved every 15 samples) */
  private rtt: { avg: number; last: number; n: number; min: number; max: number; at: string } | null = null;
  private wakeWaiters() {
    const ws = [...this.waiters];
    this.waiters.clear();
    for (const w of ws) w();
  }

  private setMeta(k: string, v: string) {
    this.sql.exec("INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, v);
  }
  private delMeta(k: string) { this.sql.exec("DELETE FROM meta WHERE key=?", k); }
  /** any call from a Claude session: keeps its review claim alive */
  private touchAgent() { this.setMeta("agent_seen_at", this.now()); }
  private getMeta(k: string): string | null {
    const r = this.one("SELECT value FROM meta WHERE key=?", k);
    return r ? String(r.value) : null;
  }
  private presence() {
    const until = this.getMeta("live_until"), seen = this.getMeta("agent_seen_at"), now = Date.now();
    const remaining = until ? Math.max(0, Math.round((Date.parse(until) - now) / 1000)) : 0;
    // in the live hour the agent only chats, so a minute without a heartbeat means the session is gone
    const online = remaining > 0 && !!seen && now - Date.parse(seen) < 60_000;
    // live status for his page: which of his messages the agent has read, and whether it is writing a reply now
    const readId = Number(this.getMeta("agent_read_id") ?? 0), readAt = this.getMeta("agent_read_at");
    let agent_state = online ? "listening" : "offline", typing_seconds = 0;
    if (online && readAt && this.inWait === 0) {
      const lastAgent = this.one("SELECT MAX(ts) AS ts FROM chat WHERE role='agent'")?.ts;
      if (!lastAgent || String(lastAgent) < readAt) {
        agent_state = "typing";
        typing_seconds = Math.max(0, Math.round((now - Date.parse(readAt)) / 1000));
      }
    }
    return { online, live_until: until, remaining_seconds: remaining, read_up_to: readId, agent_state, typing_seconds };
  }
  private chatRows(where: string, ...b: SqlStorageValue[]) {
    return this.rows(`SELECT c.id,c.ts,c.role,c.text,c.ticket_id,c.via,t.company FROM chat c
      LEFT JOIN tickets t ON t.ticket_id=c.ticket_id WHERE ${where} ORDER BY c.id LIMIT 200`, ...b);
  }

  chatStart(branch: string, minutes: number, greeting: string | null) {
    this.guard(branch);
    const m = Math.min(120, Math.max(5, Math.round(minutes || 60)));
    const lastAgent = Number(this.one("SELECT COALESCE(MAX(id),0) n FROM chat WHERE role='agent'")?.n ?? 0);
    this.setMeta("live_until", new Date(Date.now() + m * 60_000).toISOString());
    this.setMeta("agent_seen_at", this.now());
    // answers he submitted while you were away are reviewed first
    const waiting = Number(this.one("SELECT COUNT(*) n FROM answers WHERE processed=0")?.n ?? 0);
    this.setFormState(waiting ? "reviewing" : "open", null);
    const unread = this.chatRows("c.role='coordinator' AND c.id>?", lastAgent);
    const recent = this.chatRows("c.id>(SELECT COALESCE(MAX(id),0)-20 FROM chat)");
    if (greeting && greeting.trim()) this.sql.exec("INSERT INTO chat (ts,role,text) VALUES (?,?,?)", this.now(), "agent", greeting.trim().slice(0, 2000));
    this.event(null, "live", "agent", `live session started for ${m} minutes`);
    const last = Number(this.one("SELECT COALESCE(MAX(id),0) n FROM chat")?.n ?? 0);
    return { ...this.presence(), ...this.formState(), minutes: m, unread_from_coordinator: unread, recent_conversation: recent, last_message_id: last,
      workspaces_unconfirmed: this.workspaces(branch) };
  }

  async chatWait(branch: string, afterId: number, waitSeconds: number) {
    this.guard(branch);
    const deadline = Date.now() + Math.min(25, Math.max(1, waitSeconds || 20)) * 1000;
    this.inWait++;
    try {
    for (;;) {
      this.setMeta("agent_seen_at", this.now());
      const messages = this.chatRows("c.role='coordinator' AND c.id>?", afterId);
      if (messages.length) {
        // handed to the agent: his page shows these as read and the agent as typing
        this.setMeta("agent_read_id", String(Math.max(...messages.map((m) => Number(m.id)))));
        this.setMeta("agent_read_at", this.now());
      }
      const p = this.presence();
      if (messages.length || Date.now() >= deadline || p.remaining_seconds === 0) {
        return { messages, ...p, now: this.now() };
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        // re-check at least every 5 s so the heartbeat and remaining time stay fresh
        const timer = setTimeout(done, Math.max(0, Math.min(5000, deadline - Date.now())));
        this.waiters.add(done);
      });
    }
    } finally { this.inWait--; }
  }

  chatSend(branch: string, text: string, ticketId: string | null) {
    this.guard(branch);
    const t = (text ?? "").trim();
    if (!t || t.length > 2000) return { ok: false, error: "message must be 1-2000 characters" };
    if (ticketId && !this.one("SELECT 1 FROM tickets WHERE ticket_id=?", ticketId)) return { ok: false, error: `ticket ${ticketId} not in ${branch} memory` };
    this.setMeta("agent_seen_at", this.now());
    const r = this.one("INSERT INTO chat (ts,role,text,ticket_id) VALUES (?,?,?,?) RETURNING id", this.now(), "agent", t, ticketId ?? null);
    return { ok: true, id: Number(r?.id), ...this.presence() };
  }

  chatEnd(branch: string, text: string | null) {
    this.guard(branch);
    if (text && text.trim()) this.sql.exec("INSERT INTO chat (ts,role,text) VALUES (?,?,?)", this.now(), "agent", text.trim().slice(0, 2000));
    this.setMeta("live_until", this.now());
    this.event(null, "live", "agent", "live session ended");
    return { ok: true, ...this.presence() };
  }

  coordinatorSay(branch: string, text: string, raw: string | null, via: string) {
    this.guard(branch);
    const t = (text ?? "").trim();
    if (!t || t.length > 2000) return { ok: false, error: "message must be 1-2000 characters" };
    const r = this.one("INSERT INTO chat (ts,role,text,via,raw) VALUES (?,?,?,?,?) RETURNING id",
      this.now(), "coordinator", t, via === "voice" ? "voice" : "typed", raw);
    this.wakeWaiters();
    return { ok: true, id: Number(r?.id) };
  }

  /** How fast his page reaches the server (measured by his own phone), for the admin page. */
  pageSpeed(branch: string) {
    this.guard(branch);
    return this.rtt ?? (JSON.parse(this.getMeta("page_rtt") ?? "null") as typeof this.rtt);
  }

  // ---------- table rounds: he answers all rows, submits once, Claude reviews, follow-up rows appear ----------
  private formState() {
    const state = this.getMeta("form_state") ?? "open", at = this.getMeta("form_state_at");
    return { form_state: state, form_state_seconds: at ? Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000)) : 0,
      form_seq: Number(this.getMeta("form_seq") ?? 0), review_note: this.getMeta("review_note") };
  }
  private setFormState(state: string, note?: string | null) {
    this.setMeta("form_state", state);
    this.setMeta("form_state_at", this.now());
    if (note !== undefined) this.setMeta("review_note", (note ?? "").slice(0, 1000));
  }

  /** Rows for his table: today's questions (answered or not) and any still-open older ones, grouped per machine. */
  formView(branch: string, today: string) {
    this.guard(branch);
    // while a weekly table is open its rows stay visible all week, not only on the day they were asked
    const since = this.getMeta("week_open") ?? today;
    // rows he answered on an earlier day are hidden; what he submits today stays visible as done
    const rows = this.rows(`SELECT q.id AS question_id, q.ticket_id, q.question, q.evidence, q.status, q.run_date, q.prefill, q.kind,
        t.company, t.machine, t.stage, t.age_days, t.daily_status, t.daily_remark, t.crm_remark, t.last_verdict,
        (SELECT COUNT(*) FROM questions q2 WHERE q2.ticket_id=q.ticket_id AND q2.run_date=q.run_date AND q2.id<q.id) AS earlier_today,
        a.final_text AS answer, a.answer_kind, a.raw_transcript, a.processed
      FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id LEFT JOIN answers a ON a.question_id=q.id
      WHERE t.archived=0 AND t.escalated=0 AND (q.status='open' OR (q.run_date>=? AND q.status IN ('answered','processed') AND a.answer_date=?))
      ORDER BY q.id`, since < today ? since : today, today);
    const first = new Map<string, number>();
    rows.forEach((r, i) => { if (!first.has(String(r.ticket_id))) first.set(String(r.ticket_id), i); });
    rows.sort((a, b) => (first.get(String(a.ticket_id))! - first.get(String(b.ticket_id))!) || Number(a.question_id) - Number(b.question_id));
    const open = rows.filter((r) => r.status === "open").length;
    return { rows: rows.map((r) => ({ ...r, follow_up: Number(r.earlier_today) > 0 || r.kind === "follow_up" || r.kind === "date_check" })), open_rows: open, ...this.formState(), ...this.presence(), ...this.weekInfo() };
  }

  /** He presses Submit: every filled row becomes an answer bound to its question; Claude is woken at once. */
  formSubmit(branch: string, items: { question_id: number; text: string; raw?: string | null; via?: string }[], today: string) {
    this.guard(branch);
    const dl = this.getMeta("week_deadline");
    if (this.getMeta("week_open") && dl && Date.now() >= Date.parse(dl))
      return { ok: false, error: `The questions closed on ${istLabel(dl)}. The report is being prepared. Next round: ${istLabel(nextRoundIST(Date.now()))}.` };
    const saved: number[] = [], errors: string[] = [];
    for (const it of (items ?? []).slice(0, 200)) { // a full weekly table (cap 150) in one Submit
      const text = String(it?.text ?? "").trim();
      if (!text) continue;
      const r = this.submitAnswer(branch, Number(it.question_id), it.raw ? String(it.raw).slice(0, 4000) : null, text,
        it.via === "voice" ? "form_voice" : it.via === "confirm" ? "form_confirmed" : "form", today);
      if (r.ok) saved.push(Number(r.answer_id)); else errors.push(`row ${it.question_id}: ${r.error}`);
    }
    if (!saved.length) return { ok: false, error: errors[0] ?? "write at least one answer", errors };
    this.setMeta("form_seq", String(Number(this.getMeta("form_seq") ?? 0) + 1));
    // a cloud session already starting or reviewing keeps its state; it picks these rows up too (or the next one does)
    const cur = this.getMeta("form_state");
    if (cur !== "queued" && cur !== "reviewing") this.setFormState(this.presence().online ? "reviewing" : "waiting");
    this.event(null, "form_submit", "coordinator", `submitted ${saved.length} answers`);
    this.wakeWaiters();
    return { ok: true, saved: saved.length, errors, ...this.formState() };
  }

  /** Claude parks here during the session until he submits (or writes in the message box). Max 25 s per call. */
  async formWait(branch: string, afterSeq: number, afterMsgId: number, waitSeconds: number) {
    this.guard(branch);
    const deadline = Date.now() + Math.min(25, Math.max(1, waitSeconds || 20)) * 1000;
    for (;;) {
      this.touchAgent();
      const f = this.formState(), p = this.presence();
      const msgs = this.chatRows("c.role='coordinator' AND c.id>?", afterMsgId);
      // answers not judged yet (also ones he submitted while you were offline) come back at once
      const pending = Number(this.one("SELECT COUNT(*) n FROM answers WHERE processed=0")?.n ?? 0);
      if (f.form_seq > afterSeq || pending || msgs.length || Date.now() >= deadline || p.remaining_seconds === 0) {
        const answers = pending ? this.rows(`SELECT a.id AS answer_id, a.question_id, a.ticket_id, t.company, q.question,
            a.final_text AS answer_text, a.answer_kind FROM answers a JOIN questions q ON q.id=a.question_id
            JOIN tickets t ON t.ticket_id=a.ticket_id WHERE a.processed=0 ORDER BY a.id`) : [];
        if (answers.length && f.form_state !== "reviewing") this.setFormState("reviewing");
        return { submitted: f.form_seq > afterSeq || answers.length > 0, form_seq: f.form_seq, answers, side_messages: msgs, ...p, now: this.now(), ...this.weekInfo() };
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, Math.max(0, Math.min(5000, deadline - Date.now())));
        this.waiters.add(done);
      });
    }
  }

  /** Claude finished reviewing a submission. Follow-up rows (if any) were already added with ask_questions. */
  reviewDone(branch: string, note: string | null) {
    this.guard(branch);
    const open = Number(this.one(`SELECT COUNT(*) n FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id
      WHERE q.status='open' AND t.archived=0 AND t.escalated=0`)?.n ?? 0);
    this.setFormState(open ? "ready" : "done", note ?? null);
    this.delMeta("review_claim_at");
    this.event(null, "review_done", "agent", note ?? "", { open_rows: open });
    return { ok: true, open_rows: open, ...this.formState(), ...this.weekInfo() };
  }

  /** Is a weekly table open, and how many of its rows still wait for him? (the review decides whether to send the report) */
  private weekInfo() {
    const weekOpen = this.getMeta("week_open");
    const next = nextRoundIST(Date.now());
    const nextRound = { next_round: next, next_round_label: istLabel(next) };
    if (!weekOpen) return { weekly_table_open: false, window_closed: true, ...nextRound };
    const dl = this.getMeta("week_deadline");
    const rows = this.one(`SELECT COUNT(*) n, SUM(q.status='open') o FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id
      WHERE q.run_date>=? AND t.archived=0 AND t.escalated=0`, weekOpen);
    return { weekly_table_open: true, week_open: weekOpen, week_deadline: dl,
      // Saturday 09:30 to Tuesday 19:00: after the close he can no longer submit; the report is finalised
      window_closed: !!(dl && Date.now() >= Date.parse(dl)), closes_label: dl ? istLabel(dl) : null, ...nextRound,
      weekly_rows: Number(rows?.n ?? 0), weekly_rows_unanswered: Number(rows?.o ?? 0) };
  }

  // what he wrote since the agent last spoke (for runs outside the live hour)
  chatUnread(branch: string) {
    this.guard(branch);
    return this.chatRows("c.role='coordinator' AND c.id>(SELECT COALESCE(MAX(id),0) FROM chat WHERE role='agent')");
  }

  /** Read-only: the day's chat (IST date) for a review run. Never changes presence. */
  chatHistory(branch: string, date: string) {
    this.guard(branch);
    const dayStart = new Date(Date.parse(`${date}T00:00:00+05:30`)).toISOString();
    const dayEnd = new Date(Date.parse(`${date}T00:00:00+05:30`) + 86_400_000).toISOString();
    return { date, messages: this.chatRows("c.ts>=? AND c.ts<?", dayStart, dayEnd), ...this.presence() };
  }

  chatPoll(branch: string, afterId: number, rttMs?: number) {
    this.guard(branch);
    if (rttMs && Number.isFinite(rttMs) && rttMs > 0 && rttMs < 60_000) {
      const r = this.rtt ?? (JSON.parse(this.getMeta("page_rtt") ?? "null") as typeof this.rtt)
        ?? { avg: rttMs, last: rttMs, n: 0, min: rttMs, max: rttMs, at: this.now() };
      r.n++; r.last = Math.round(rttMs); r.avg = Math.round(r.avg * 0.8 + rttMs * 0.2);
      r.min = Math.min(r.min, r.last); r.max = Math.max(r.max, r.last); r.at = this.now();
      this.rtt = r;
      if (r.n % 15 === 1) this.setMeta("page_rtt", JSON.stringify(r));
    }
    return { messages: this.chatRows("c.id>?", afterId), ...this.presence() };
  }

  // The answer text is built by the server from the coordinator's own stored messages, so the agent cannot put words in his mouth.
  recordChatAnswer(branch: string, questionId: number, messageIds: number[], today: string) {
    this.guard(branch);
    const ids = [...new Set((messageIds ?? []).map(Number).filter(Number.isInteger))];
    if (!ids.length || ids.length > 20) return { ok: false, error: "give 1-20 message ids" };
    const rows = this.rows(`SELECT id,role,text,raw FROM chat WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids);
    if (rows.length !== ids.length) return { ok: false, error: "some message ids do not exist in this branch's chat" };
    if (rows.some((r) => r.role !== "coordinator")) return { ok: false, error: "only the coordinator's own messages can form an answer" };
    const text = rows.map((r) => String(r.text)).join("\n");
    const raw = rows.map((r) => r.raw).filter(Boolean).join(" ") || null;
    const res = this.submitAnswer(branch, questionId, raw as string | null, text, "live_chat", today);
    if (res.ok) this.dropWorkspace(String(res.ticket_id), "committed as an answer");
    return res.ok ? { ...res, answer_text: text } : res;
  }

  // ---------- ticket workspace: unconfirmed, in-progress state of one ticket's conversation ----------
  private dropWorkspace(ticketId: string, why: string) {
    if (!this.one("SELECT 1 FROM workspaces WHERE ticket_id=?", ticketId)) return;
    this.sql.exec("DELETE FROM workspaces WHERE ticket_id=?", ticketId);
    this.event(ticketId, "workspace", "system", `draft cleared: ${why}`);
  }
  private purgeWorkspaces() {
    for (const r of this.rows("SELECT ticket_id FROM workspaces WHERE expires_at < ?", this.now()))
      this.dropWorkspace(String(r.ticket_id), `expired after ${WS_TTL_DAYS} days unconfirmed`);
  }

  workspaces(branch: string) {
    this.guard(branch);
    this.purgeWorkspaces();
    return this.rows(`SELECT w.ticket_id,w.question_id,w.status,w.slots,w.open_issues,w.next_move,w.updated_at,w.expires_at,t.company
      FROM workspaces w LEFT JOIN tickets t ON t.ticket_id=w.ticket_id ORDER BY w.updated_at DESC`)
      .map((r) => ({ ...r, slots: JSON.parse(String(r.slots ?? "{}")) }));
  }

  saveWorkspace(branch: string, w: WorkspaceIn) {
    this.guard(branch);
    this.purgeWorkspaces();
    if (w.status === "drop") { this.dropWorkspace(String(w.ticket_id), "dropped by agent"); return { ok: true, dropped: true }; }
    const t = this.one("SELECT 1 FROM tickets WHERE ticket_id=? AND archived=0 AND escalated=0", w.ticket_id);
    const res = validateWorkspace(w, { branch, ticketExists: !!t });
    if (!res.ok) return { ok: false, errors: res.errors };
    const ids = [...new Set(Object.values(w.slots ?? {}).flatMap((s) => s?.message_ids ?? []))];
    if (ids.length) {
      const rows = this.rows(`SELECT id,role FROM chat WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
      if (rows.length !== ids.length || rows.some((r) => r.role !== "coordinator"))
        return { ok: false, errors: ["slot message_ids must be existing messages written by the coordinator"] };
    }
    if (w.question_id != null) {
      const q = this.one("SELECT ticket_id FROM questions WHERE id=?", w.question_id);
      if (!q || q.ticket_id !== w.ticket_id) return { ok: false, errors: [`question ${w.question_id} does not belong to ${w.ticket_id}`] };
    }
    const slots: Record<string, { value: string | null; message_ids: number[] }> = {};
    for (const [k, s] of Object.entries(w.slots ?? {})) slots[k] = { value: (s?.value ?? "").trim() || null, message_ids: s?.message_ids ?? [] };
    const expires = new Date(Date.now() + WS_TTL_DAYS * 86_400_000).toISOString();
    this.sql.exec(
      `INSERT INTO workspaces (ticket_id,question_id,status,slots,open_issues,next_move,updated_at,expires_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(ticket_id) DO UPDATE SET question_id=COALESCE(excluded.question_id, workspaces.question_id), status=excluded.status,
         slots=excluded.slots, open_issues=excluded.open_issues, next_move=excluded.next_move, updated_at=excluded.updated_at, expires_at=excluded.expires_at`,
      w.ticket_id, w.question_id ?? null, w.status, JSON.stringify(slots), w.open_issues ?? null, w.next_move ?? null, this.now(), expires);
    return { ok: true, expires_at: expires };
  }

  pendingAnswers(branch: string) {
    this.guard(branch);
    return this.rows(
      `SELECT a.id AS answer_id, a.ticket_id, a.final_text, a.raw_transcript, a.answer_kind, a.answer_date,
              q.question, q.run_date
       FROM answers a JOIN questions q ON q.id=a.question_id WHERE a.processed=0 ORDER BY a.id`);
  }

  unansweredQuestions(branch: string, beforeDate: string) {
    this.guard(branch);
    return this.rows("SELECT id, ticket_id, run_date, question FROM questions WHERE status='open' AND run_date < ? ORDER BY id", beforeDate);
  }

  // ---------- the write gate ----------
  proposeUpdate(branch: string, p: Proposal, today: string) {
    this.guard(branch);
    this.touchAgent();
    const t = this.one("SELECT ticket_id, tries, promised_date FROM tickets WHERE ticket_id=?", p.ticket_id);
    let ans: Row | null = null;
    if (p.answer_id != null) ans = this.one("SELECT * FROM answers WHERE id=?", p.answer_id);
    const res = validateProposal(p, {
      branch, ticketExists: !!t, today,
      answerText: ans ? String(ans.final_text) : null,
      answerTicketId: ans ? String(ans.ticket_id) : null,
      answerDate: ans ? String(ans.answer_date) : null,
    });
    if (!res.ok) {
      this.sql.exec("INSERT INTO reviews (ts,ticket_id,proposal,errors) VALUES (?,?,?,?)",
        this.now(), p.ticket_id, JSON.stringify(p), JSON.stringify(res.errors));
      return { saved: false, errors: res.errors, note: "Sent to the Needs review list. Fix and propose again, or leave for a human." };
    }
    // tries are counted by code, never by the agent, and at most once per day: several sessions on one day
    // (live hour + other runs) must not push a ticket to escalation in a single day
    const prev = Number(t?.tries ?? 0);
    const miss = ["vague", "contradicts", "no_answer"].includes(p.verdict);
    const countedToday = miss && this.missDays(p.ticket_id, today).includes(today);
    const tries = p.verdict === "clear" ? 0 : miss && !countedToday ? prev + 1 : prev;
    const sets = ["last_verdict=?", "tries=?", "summary=?", "next_action=?", "next_follow_up=?", "updated_at=?"];
    const vals: SqlStorageValue[] = [p.verdict, tries, p.summary, p.next_action, p.next_follow_up ?? null, this.now()];
    if (p.answer_id != null) {
      // facts only change when they come from a confirmed, quoted answer
      for (const [k, v] of [["belief_status", p.status], ["owner", p.owner], ["owner_name", p.owner_name],
                            ["pending_item", p.pending_item], ["promised_date", p.promised_date]] as const) {
        if (v != null && v !== "") { sets.push(`${k}=?`); vals.push(v); }
      }
      if (p.confirmed_remark) {
        sets.push("confirmed_remark=?", "confirmed_at=?", "confirmed_answer_id=?", "remark_stale=0", "stale_reason=NULL");
        vals.push(p.confirmed_remark.trim(), this.now(), p.answer_id);
      }
      // a close date that moves is a slip: counted for the management page
      if (p.promised_date && t?.promised_date && String(t.promised_date) !== p.promised_date) sets.push("promise_changes=COALESCE(promise_changes,0)+1");
      if (p.remark_status) { sets.push("remark_status=?"); vals.push(p.remark_status); }
      if (p.machines_total != null) { sets.push("machines_total=?"); vals.push(p.machines_total); }
      if (p.machines_done != null) { sets.push("machines_done=?"); vals.push(p.machines_done); }
      this.sql.exec("UPDATE answers SET processed=1 WHERE id=?", p.answer_id);
    }
    if (p.verdict === "no_answer") {
      this.sql.exec("UPDATE questions SET status='expired' WHERE ticket_id=? AND status='open' AND run_date < ?", p.ticket_id, today);
    } else if (p.answer_id != null) {
      this.sql.exec("UPDATE questions SET status='processed' WHERE id=(SELECT question_id FROM answers WHERE id=?)", p.answer_id);
    }
    this.sql.exec(`UPDATE tickets SET ${sets.join(",")} WHERE ticket_id=?`, ...vals, p.ticket_id);
    this.event(p.ticket_id, "update", "agent", p.summary, { verdict: p.verdict, quote: p.quote, answer_id: p.answer_id, tries });
    return { saved: true, tries };
  }

  /** IST days with a vague / contradicts / no_answer verdict since the ticket's last clear verdict. */
  private missDays(ticketId: string, _today: string): string[] {
    const lastClear = this.one(`SELECT MAX(ts) AS ts FROM events WHERE ticket_id=? AND type='update'
      AND json_extract(meta,'$.verdict')='clear'`, ticketId)?.ts ?? "";
    return this.rows(`SELECT DISTINCT date(ts,'+330 minutes') AS d FROM events WHERE ticket_id=? AND type='update' AND ts>?
      AND json_extract(meta,'$.verdict') IN ('vague','contradicts','no_answer') ORDER BY d`, ticketId, String(lastClear))
      .map((r) => String(r.d));
  }

  /** Admin undo of an escalation: questions may resume, tries recounted with the once-per-day rule. */
  unescalate(branch: string, ticketId: string) {
    this.guard(branch);
    const t = this.one("SELECT ticket_id FROM tickets WHERE ticket_id=? AND escalated=1", ticketId);
    if (!t) return { ok: false, error: "ticket is not escalated in this branch" };
    const tries = this.missDays(ticketId, "").length;
    this.sql.exec("UPDATE tickets SET escalated=0, tries=?, next_action=?, updated_at=? WHERE ticket_id=?",
      tries, "Escalation undone by admin: ask again", this.now(), ticketId);
    this.event(ticketId, "unescalated", "admin", `escalation undone, tries recounted to ${tries}`);
    return { ok: true, tries };
  }

  /** Admin only: wipe this branch's whole memory (tickets, chat, answers, reports, people, playbook, drafts). */
  async purgeAll(branch: string) {
    this.guard(branch);
    await this.ctx.storage.deleteAll();
    this.rtt = null;
    this.sql.exec(SCHEMA);
    this.migrate(); // the later columns too, or his page breaks until the object restarts
    return { ok: true };
  }

  escalatedTickets(branch: string) {
    this.guard(branch);
    return this.rows("SELECT ticket_id,company,tries,next_action,updated_at FROM tickets WHERE escalated=1 AND archived=0 ORDER BY updated_at DESC");
  }

  escalate(branch: string, ticketId: string, reason: string, to: string) {
    this.guard(branch);
    const t = this.one("SELECT ticket_id FROM tickets WHERE ticket_id=?", ticketId);
    if (!t) return { ok: false, error: "ticket not in this branch" };
    this.sql.exec("UPDATE tickets SET escalated=1, next_action=?, updated_at=? WHERE ticket_id=?", `Escalated to ${to}`, this.now(), ticketId);
    this.sql.exec("UPDATE questions SET status='expired' WHERE ticket_id=? AND status='open'", ticketId);
    this.dropWorkspace(ticketId, "escalated");
    this.event(ticketId, "escalated", "agent", reason, { to });
    return { ok: true };
  }

  // ---------- playbook: the agent's own lessons, kept per branch ----------
  getPlaybook(branch: string) {
    this.guard(branch);
    return { notes: this.rows("SELECT id,category,note,run_date,updated_at FROM playbook ORDER BY category, id") };
  }

  savePlaybookNote(branch: string, category: string, note: string, replacesId: number | null, today: string) {
    this.guard(branch);
    const count = Number(this.one("SELECT COUNT(*) n FROM playbook")?.n ?? 0);
    const target = replacesId != null ? this.one("SELECT id FROM playbook WHERE id=?", replacesId) : null;
    if (replacesId != null && !target) return { saved: false, errors: [`note ${replacesId} not found`] };
    const res = validatePlaybookNote({ category, note }, count, !!target);
    if (!res.ok) return { saved: false, errors: res.errors };
    const text = note.trim();
    if (target) {
      this.sql.exec("UPDATE playbook SET category=?, note=?, run_date=?, updated_at=? WHERE id=?", category, text, today, this.now(), replacesId);
      this.event(null, "playbook", "agent", `updated note ${replacesId}: ${text}`, { category });
      return { saved: true, id: replacesId, replaced: true };
    }
    const r = this.one("INSERT INTO playbook (category,note,run_date,created_at,updated_at) VALUES (?,?,?,?,?) RETURNING id",
      category, text, today, this.now(), this.now());
    this.event(null, "playbook", "agent", `new note: ${text}`, { category });
    return { saved: true, id: Number(r?.id), replaced: false };
  }

  deletePlaybookNote(branch: string, id: number) {
    this.guard(branch);
    this.sql.exec("DELETE FROM playbook WHERE id=?", id);
    this.event(null, "playbook", "admin", `deleted note ${id}`);
    return { ok: true };
  }

  // ---------- people registry ----------
  getPeople(branch: string) {
    this.guard(branch);
    return {
      people: this.rows("SELECT id,name,role,aliases,note,source FROM people ORDER BY role, name")
        .map((p) => ({ ...p, aliases: JSON.parse(String(p.aliases ?? "[]")) })),
    };
  }

  savePerson(branch: string, p: PersonIn, fromAdmin: boolean) {
    this.guard(branch);
    const ans = !fromAdmin && p.answer_id != null ? this.one("SELECT final_text FROM answers WHERE id=?", p.answer_id) : null;
    const res = validatePerson(p, { fromAdmin, answerText: ans ? String(ans.final_text) : null });
    if (!res.ok) {
      if (!fromAdmin) this.sql.exec("INSERT INTO reviews (ts,ticket_id,proposal,errors) VALUES (?,?,?,?)",
        this.now(), null, JSON.stringify({ person: p }), JSON.stringify(res.errors));
      return { saved: false, errors: res.errors };
    }
    const name = p.name.trim();
    const aliases = JSON.stringify([...new Set((p.aliases ?? []).map((a) => a.trim()).filter(Boolean))]);
    const source = fromAdmin ? "admin" : `answer ${p.answer_id}: "${(p.quote ?? "").slice(0, 120)}"`;
    this.sql.exec(
      `INSERT INTO people (name,name_norm,role,aliases,note,source,updated_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(name_norm) DO UPDATE SET role=excluded.role, aliases=excluded.aliases,
         note=COALESCE(excluded.note, people.note), source=excluded.source, updated_at=excluded.updated_at`,
      name, normalize(name), p.role, aliases, p.note ?? null, source, this.now());
    this.event(null, "person", fromAdmin ? "admin" : "agent", `${name}: ${p.role}`, { aliases: JSON.parse(aliases), source });
    return { saved: true };
  }

  deletePerson(branch: string, id: number) {
    this.guard(branch);
    this.sql.exec("DELETE FROM people WHERE id=?", id);
    this.event(null, "person", "admin", `deleted person ${id}`);
    return { ok: true };
  }

  // ---------- runs, reports, review ----------
  logRun(branch: string, runDate: string, mode: string, notes: string, stats: unknown, decisions: unknown) {
    this.guard(branch);
    this.snapshotIfNeeded(runDate);
    this.sql.exec("INSERT INTO runs (run_date,mode,ts,notes,stats,decisions) VALUES (?,?,?,?,?,?)",
      runDate, mode, this.now(), notes, JSON.stringify(stats ?? null), JSON.stringify(decisions ?? null));
    return { ok: true };
  }

  saveReport(branch: string, reportDate: string, markdown: string) {
    this.guard(branch);
    if (!markdown || markdown.length > 60000) return { ok: false, error: "report must be 1-60000 characters" };
    // facts check: every ticket id in the report must exist in this branch's memory
    const known = new Set(this.rows("SELECT ticket_id FROM tickets").map((r) => String(r.ticket_id)));
    const unknown = [...new Set((markdown.match(/20\d\d-[A-Za-z]{3}-TKT-\d+/g) ?? []).filter((t) => !known.has(t)))];
    if (unknown.length) return { ok: false, error: `report mentions tickets not in ${branch} memory: ${unknown.join(", ")}` };
    // review gate: the report goes straight to management, so the review must be finished first
    const gaps = this.reviewGaps(reportDate);
    if (gaps.length) return { ok: false, error: "review not finished, report not sent", gaps };
    const now = this.now();
    // one report per day: a newer one replaces the earlier one
    this.sql.exec("UPDATE reports SET status='replaced' WHERE report_date=? AND status='sent'", reportDate);
    const r = this.one("INSERT INTO reports (report_date,markdown,status,created_at,approved_at) VALUES (?,?, 'sent', ?, ?) RETURNING id",
      reportDate, markdown, now, now);
    this.event(null, "report", "agent", `report ${r?.id} sent to management`);
    return { ok: true, report_id: Number(r?.id), status: "sent to management" };
  }

  /** What still blocks today's report: live chat still on, answers not judged, chat tickets not reviewed. */
  reviewGaps(reportDate: string): string[] {
    const gaps: string[] = [];
    const p = this.presence();
    if (p.remaining_seconds > 0) gaps.push("the live chat is still on: call chat_end first");
    if (this.getMeta("form_state") === "reviewing") gaps.push("a submission is still in review: finish it with review_done");
    const dayStart = new Date(Date.parse(`${reportDate}T00:00:00+05:30`)).toISOString();
    for (const a of this.rows("SELECT id,ticket_id FROM answers WHERE processed=0 AND answered_at >= ?", dayStart))
      gaps.push(`answer ${a.id} (${a.ticket_id}) not judged: propose_update it`);
    // every ticket asked about in the chat today needs a verdict (propose_update or escalate) after it was first asked
    for (const c of this.rows(`SELECT ticket_id, MIN(ts) AS first FROM chat WHERE role='agent' AND ticket_id IS NOT NULL AND ts >= ?
        GROUP BY ticket_id`, dayStart)) {
      const done = this.one("SELECT 1 FROM events WHERE ticket_id=? AND type IN ('update','escalated') AND ts >= ? LIMIT 1", c.ticket_id, c.first);
      const gone = this.one("SELECT 1 FROM tickets WHERE ticket_id=? AND archived=1", c.ticket_id);
      if (!done && !gone) gaps.push(`${c.ticket_id}: asked in chat today but no verdict yet`);
    }
    return gaps;
  }

  // ---------- cloud review sessions: the Worker starts one when he submits (no PC, no open session) ----------
  /**
   * Decide whether the Worker should start a cloud Claude session now. One at a time: a session counts as running
   * until review_done, or until it has been silent for 6 minutes (crashed / timed out), then it may be started again.
   */
  claimReview(branch: string, reason: string) {
    this.guard(branch);
    const now = Date.now();
    const claimAt = this.getMeta("review_claim_at"), seen = this.getMeta("agent_seen_at");
    const lastSign = Math.max(claimAt ? Date.parse(claimAt) : 0, seen && claimAt ? Date.parse(seen) : 0);
    if (claimAt && now - lastSign < 6 * 60_000) return { fire: false, why: "a review session is already running" };
    if (this.presence().remaining_seconds > 0) return { fire: false, why: "a live session is open" };
    const pending = Number(this.one("SELECT COUNT(*) n FROM answers WHERE processed=0")?.n ?? 0);
    const deadline = this.getMeta("week_deadline"), weekOpen = this.getMeta("week_open");
    // the Tuesday close passed with the report still not sent (before that, only a fully answered table is sent)
    let finalizeDue = !!(weekOpen && deadline && now >= Date.parse(deadline));
    if (weekOpen && !finalizeDue && !pending) {
      // every row answered and reviewed, but the report did not go (session stopped early): send it after 5 quiet minutes
      const st = this.getMeta("form_state"), at = Date.parse(this.getMeta("form_state_at") ?? "");
      const w = this.one(`SELECT COUNT(*) n, SUM(q.status='open') o FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id
        WHERE q.run_date>=? AND t.archived=0 AND t.escalated=0`, weekOpen);
      finalizeDue = Number(w?.n ?? 0) > 0 && Number(w?.o ?? 0) === 0 && (st === "done" || st === "ready") && now - at >= 5 * 60_000;
    }
    const what = pending ? "review" : finalizeDue ? "finalize" : null;
    if (!what) return { fire: false, why: "nothing to review" };
    this.setMeta("review_claim_at", new Date(now).toISOString());
    if (pending) this.setFormState("queued");
    else if (what === "finalize") this.setFormState("finalizing");
    this.event(null, "review_claim", "worker", `${what} (${reason}), ${pending} answers waiting`);
    return { fire: true, what, pending };
  }

  /** Result of the start request, for the admin page; a failed start frees the claim so the next try can fire. */
  noteFire(branch: string, ok: boolean, info: string) {
    this.guard(branch);
    this.setMeta("last_fire", JSON.stringify({ at: this.now(), ok, info: info.slice(0, 300) }));
    if (!ok) {
      this.delMeta("review_claim_at");
      if (this.getMeta("form_state") === "queued") this.setFormState("waiting");
    }
    return { ok: true };
  }

  reviewStatus(branch: string) {
    this.guard(branch);
    return { last_fire: JSON.parse(this.getMeta("last_fire") ?? "null"), claim_at: this.getMeta("review_claim_at"),
      week_open: this.getMeta("week_open"), week_deadline: this.getMeta("week_deadline"), ...this.formState() };
  }

  // ---------- the weekly table (open Saturday 09:30 to Tuesday 19:00 IST) and the management report ----------
  /** Saturday prep opened the table: rows stay until the report is sent; at the Tuesday close submits stop and the report is finalised. */
  openWeek(branch: string, today: string, deadline: string) {
    this.guard(branch);
    if (isNaN(Date.parse(deadline))) return { ok: false, error: "deadline must be an ISO date-time" };
    if (Date.parse(deadline) > Date.now() + 4 * 86_400_000)
      return { ok: false, error: "the window is Saturday 09:30 to Tuesday 19:00 IST: deadline must be within 4 days (the coming Tuesday 19:00 IST)" };
    this.setMeta("week_open", today);
    this.setMeta("week_deadline", new Date(Date.parse(deadline)).toISOString());
    this.delMeta("review_claim_at");
    this.setFormState("open", null);
    this.event(null, "week_open", "agent", `weekly table opened, deadline ${deadline}`);
    return { ok: true, week_open: today, week_deadline: this.getMeta("week_deadline") };
  }

  private weeklyInputs(reportDate: string, sheet: unknown, o: { beforeId?: number; weekOpen?: string | null } = {}) {
    const last = o.beforeId
      ? this.one("SELECT created_at, data FROM weekly_reports WHERE status='sent' AND id<? ORDER BY id DESC LIMIT 1", o.beforeId)
      : this.one("SELECT created_at, data FROM weekly_reports WHERE status='sent' ORDER BY id DESC LIMIT 1");
    const since = last ? String(last.created_at) : new Date(Date.parse(reportDate + "T00:00:00+05:30") - 7 * 86_400_000).toISOString();
    const closed = this.rows(`SELECT DISTINCT e.ticket_id, t.created, t.age_days FROM events e JOIN tickets t ON t.ticket_id=e.ticket_id
      WHERE e.type='archived' AND e.ts>=? AND t.archived=1`, since).map((r) => ({
        ticket_id: String(r.ticket_id),
        age_days: /^\d{4}-\d{2}-\d{2}$/.test(String(r.created ?? "")) ? Math.max(0, Math.round((Date.parse(reportDate) - Date.parse(String(r.created))) / 86_400_000)) : (r.age_days == null ? null : Number(r.age_days)),
      }));
    let lastWeek: { tickets: ReportTicket[] } | null = null;
    if (last) try {
      const d = JSON.parse(String(last.data));
      lastWeek = { tickets: [...(d.stages ?? []).flatMap((g: any) => g.tickets ?? []), ...(d.mismatch ?? [])] };
    } catch { /* first report */ }
    const from = o.weekOpen ?? this.getMeta("week_open") ?? reportDate;
    const qs = this.rows(`SELECT q.id, q.ticket_id, q.created_at, a.answered_at,
        (SELECT COUNT(*) FROM questions q2 WHERE q2.ticket_id=q.ticket_id AND q2.run_date>=? AND q2.id<q.id) AS earlier
      FROM questions q LEFT JOIN answers a ON a.question_id=q.id WHERE q.run_date>=?`, from, from);
    const mins = qs.filter((q) => q.answered_at).map((q) => (Date.parse(String(q.answered_at)) - Date.parse(String(q.created_at))) / 60_000).sort((a, b) => a - b);
    const coordinator = { asked: qs.filter((q) => !Number(q.earlier)).length, answered: qs.filter((q) => q.answered_at).length,
      follow_ups: qs.filter((q) => Number(q.earlier) > 0).length, median_answer_minutes: mins.length ? Math.round(mins[Math.floor(mins.length / 2)]) : null };
    const tickets = this.rows(`SELECT t.*, (SELECT a.final_text FROM answers a WHERE a.ticket_id=t.ticket_id ORDER BY a.id DESC LIMIT 1) AS last_answer
      FROM tickets t WHERE t.archived=0`) as any[];
    return { reportDate, tickets, closed, lastWeek, coordinator, sheet: (sheet && typeof sheet === "object" ? sheet : null) as any };
  }

  /** What still blocks the weekly report: answers not judged, a review still running, a live session on. */
  private weeklyGaps(): string[] {
    const gaps: string[] = [];
    if (this.presence().remaining_seconds > 0) gaps.push("a live session is still on: call chat_end first");
    if (this.getMeta("form_state") === "reviewing") gaps.push("a submission is still in review: finish it with review_done");
    for (const a of this.rows("SELECT id,ticket_id FROM answers WHERE processed=0"))
      gaps.push(`answer ${a.id} (${a.ticket_id}) not judged: propose_update it`);
    // the report goes only when every row is answered and reviewed; only the Tuesday close sends it with rows open
    const weekOpen = this.getMeta("week_open"), dl = this.getMeta("week_deadline");
    if (weekOpen && !(dl && Date.now() >= Date.parse(dl))) {
      const open = Number(this.one(`SELECT COUNT(*) n FROM questions q JOIN tickets t ON t.ticket_id=q.ticket_id
        WHERE q.status='open' AND q.run_date>=? AND t.archived=0 AND t.escalated=0`, weekOpen)?.n ?? 0);
      if (open) gaps.push(`${open} weekly rows are still unanswered: the report goes only when every row is answered and reviewed, or at the Tuesday close`);
    }
    return gaps;
  }

  /** The report exactly as it would be sent now (colours and order by code), so Claude can check it first. */
  weeklyPreview(branch: string, reportDate: string, sheet: unknown) {
    this.guard(branch);
    this.touchAgent();
    return { ...buildWeekly(this.weeklyInputs(reportDate, sheet)), gaps: this.weeklyGaps() };
  }

  /** Freeze and send the weekly report to the management page. Rows still unanswered go in as red. */
  saveWeekly(branch: string, reportDate: string, note: string, sheet: unknown) {
    this.guard(branch);
    const n = (note ?? "").trim();
    if (n.length < 20 || n.length > 3000) return { ok: false, error: "note must be 20-3000 characters" };
    const known = new Set(this.rows("SELECT ticket_id FROM tickets").map((r) => String(r.ticket_id)));
    const unknown = [...new Set((n.match(/20\d\d-[A-Za-z]{3}-TKT-\d+/g) ?? []).filter((t) => !known.has(t)))];
    if (unknown.length) return { ok: false, error: `note mentions tickets not in ${branch} memory: ${unknown.join(", ")}` };
    const gaps = this.weeklyGaps();
    if (gaps.length) return { ok: false, error: "review not finished, report not sent", gaps };
    const { stages, mismatch, groups, metrics } = buildWeekly(this.weeklyInputs(reportDate, sheet));
    const now = this.now();
    this.sql.exec("UPDATE weekly_reports SET status='replaced' WHERE week_end=? AND status='sent'", reportDate);
    const weekOpen = this.getMeta("week_open");
    const r = this.one("INSERT INTO weekly_reports (week_end,created_at,note,data,metrics,status) VALUES (?,?,?,?,?, 'sent') RETURNING id",
      reportDate, now, n, JSON.stringify({ stages, mismatch, groups, week_open: weekOpen }), JSON.stringify(metrics));
    if (weekOpen) this.sql.exec("UPDATE questions SET status='expired' WHERE status='open' AND run_date>=?", weekOpen);
    this.delMeta("week_open"); this.delMeta("week_deadline"); this.delMeta("review_claim_at");
    this.setFormState("done", "The weekly report has been sent to management. Thank you!");
    this.event(null, "weekly_report", "agent", `weekly report ${r?.id} sent to management`);
    return { ok: true, report_id: Number(r?.id), status: "sent to management", metrics };
  }

  /**
   * Admin: take back the last weekly report (hidden from management, kept as 'withdrawn') and put its unanswered
   * rows back on his page until `deadline`. For a report sent before he really answered.
   */
  reopenWeek(branch: string, deadline: string) {
    this.guard(branch);
    if (this.getMeta("week_open")) return { ok: false, error: "a weekly table is already open" };
    const last = this.one("SELECT id, created_at, data FROM weekly_reports WHERE status='sent' ORDER BY id DESC LIMIT 1");
    if (!last) return { ok: false, error: "no weekly report to reopen" };
    let weekOpen: string | null = null;
    try { weekOpen = JSON.parse(String(last.data)).week_open ?? null; } catch { /* older report */ }
    if (!weekOpen) {
      const prev = this.one("SELECT created_at FROM weekly_reports WHERE status='sent' AND id<? ORDER BY id DESC LIMIT 1", last.id);
      weekOpen = String(this.one("SELECT MIN(run_date) d FROM questions WHERE created_at>? AND created_at<=?",
        prev ? String(prev.created_at) : "", String(last.created_at))?.d ?? "");
    }
    if (!weekOpen) return { ok: false, error: "could not find that week's questions" };
    this.sql.exec("UPDATE weekly_reports SET status='withdrawn' WHERE id=?", last.id);
    this.sql.exec(`UPDATE questions SET status='open' WHERE status='expired' AND run_date>=?
      AND id NOT IN (SELECT question_id FROM answers) AND ticket_id IN (SELECT ticket_id FROM tickets WHERE archived=0 AND escalated=0)`, weekOpen);
    const reopened = Number(this.one("SELECT COUNT(*) n FROM questions WHERE status='open' AND run_date>=?", weekOpen)?.n ?? 0);
    this.setMeta("week_open", weekOpen);
    this.setMeta("week_deadline", new Date(Date.parse(deadline)).toISOString());
    this.delMeta("review_claim_at");
    this.setFormState("open", null);
    this.event(null, "week_reopened", "admin", `report ${last.id} withdrawn, ${reopened} rows open again until ${deadline}`);
    return { ok: true, withdrawn_report: Number(last.id), week_open: weekOpen, rows_open: reopened, week_deadline: this.getMeta("week_deadline") };
  }

  /** Admin: recompute the last sent weekly report from current memory (same note and date), e.g. after a report change. */
  rebuildWeekly(branch: string) {
    this.guard(branch);
    const last = this.one("SELECT id, week_end, data, metrics FROM weekly_reports WHERE status='sent' ORDER BY id DESC LIMIT 1");
    if (!last) return { ok: false, error: "no weekly report to rebuild" };
    let weekOpen: string | null = null, sheet: unknown = null;
    try { weekOpen = JSON.parse(String(last.data)).week_open ?? null; } catch { /* older report */ }
    try { sheet = JSON.parse(String(last.metrics)).sheet ?? null; } catch { /* none */ }
    const { stages, mismatch, groups, metrics } = buildWeekly(this.weeklyInputs(String(last.week_end), sheet, { beforeId: Number(last.id), weekOpen: weekOpen ?? String(last.week_end) }));
    this.sql.exec("UPDATE weekly_reports SET data=?, metrics=? WHERE id=?",
      JSON.stringify({ stages, mismatch, groups, week_open: weekOpen }), JSON.stringify(metrics), last.id);
    this.event(null, "weekly_rebuilt", "admin", `weekly report ${last.id} recomputed`);
    return { ok: true, report_id: Number(last.id) };
  }

  weeklyHistory(branch: string, limit = 26) {
    this.guard(branch);
    return this.rows("SELECT id,week_end,created_at,note,data,metrics FROM weekly_reports WHERE status='sent' ORDER BY id DESC LIMIT ?", limit)
      .map((r) => ({ ...r, data: JSON.parse(String(r.data)), metrics: JSON.parse(String(r.metrics)) }));
  }

  listReports(branch: string, limit = 10) {
    this.guard(branch);
    return this.rows("SELECT id,report_date,status,created_at,approved_at,markdown FROM reports ORDER BY id DESC LIMIT ?", limit);
  }

  sentReports(branch: string, limit = 14) {
    this.guard(branch);
    return this.rows("SELECT id,report_date,approved_at AS sent_at,markdown FROM reports WHERE status='sent' ORDER BY id DESC LIMIT ?", limit);
  }

  approveReport(branch: string, id: number) {
    this.guard(branch);
    this.sql.exec("UPDATE reports SET status='approved', approved_at=? WHERE id=? AND status='draft'", this.now(), id);
    return this.one("SELECT id,status,approved_at FROM reports WHERE id=?", id);
  }

  reviewQueue(branch: string) {
    this.guard(branch);
    return this.rows("SELECT id,ts,ticket_id,proposal,errors FROM reviews WHERE resolved=0 ORDER BY id DESC LIMIT 50");
  }

  resolveReview(branch: string, id: number) {
    this.guard(branch);
    this.sql.exec("UPDATE reviews SET resolved=1 WHERE id=?", id);
    return { ok: true };
  }

  stats(branch: string, today?: string) {
    this.guard(branch);
    return {
      ...(today ? {
        runs_today: this.one("SELECT COUNT(*) n FROM runs WHERE run_date=?", today)?.n,
        questions_asked_today: this.one("SELECT COUNT(*) n FROM questions WHERE run_date=?", today)?.n,
        report_saved_today: !!this.one("SELECT 1 FROM reports WHERE report_date=?", today),
        ...this.weekInfo(),
      } : {}),
      playbook_notes: this.one("SELECT COUNT(*) n FROM playbook")?.n,
      people: this.one("SELECT COUNT(*) n FROM people")?.n,
      active: this.one("SELECT COUNT(*) n FROM tickets WHERE archived=0")?.n,
      escalated: this.one("SELECT COUNT(*) n FROM tickets WHERE archived=0 AND escalated=1")?.n,
      open_questions: this.one("SELECT COUNT(*) n FROM questions WHERE status='open'")?.n,
      unprocessed_answers: this.one("SELECT COUNT(*) n FROM answers WHERE processed=0")?.n,
      needs_review: this.one("SELECT COUNT(*) n FROM reviews WHERE resolved=0")?.n,
      last_run: this.one("SELECT run_date, mode, ts FROM runs ORDER BY id DESC LIMIT 1"),
    };
  }
}
