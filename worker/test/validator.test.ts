import { describe, it, expect } from "vitest";
import {
  validateProposal, validateQuestions, validatePlaybookNote, validatePerson, validateWorkspace, normalize, PLAYBOOK_MAX_NOTES, type Proposal,
} from "../src/validator";

const T = "2026-Nov-TKT-90001";
const ctx = (o: Partial<Parameters<typeof validateProposal>[1]> = {}) => ({
  branch: "DEL", ticketExists: true, today: "2026-12-11",
  answerText: "Haan motor check kiya, motor ka part chahiye, Ravi sir Monday 14 tak denge",
  answerTicketId: T, answerDate: "2026-12-10", ...o,
});
const good: Proposal = {
  branch: "DEL", ticket_id: T, answer_id: 7, verdict: "clear", status: "Part Pending", owner: "Spares",
  owner_name: "Ravi", pending_item: "motor part", promised_date: "2026-12-14",
  quote: "motor ka part chahiye, Ravi sir Monday 14 tak denge",
  summary: "Motor checked; motor part needed from spares (Ravi), promised Mon 14-Dec.",
  next_action: "Ask on 14-Dec whether the part arrived", next_follow_up: "2026-12-14",
};

describe("validateProposal", () => {
  it("accepts a quoted, bound, in-branch update", () => {
    expect(validateProposal(good, ctx())).toEqual({ ok: true, errors: [] });
  });
  it("rejects another branch", () => {
    expect(validateProposal({ ...good, branch: "BLR" }, ctx()).ok).toBe(false);
  });
  it("rejects a ticket not in this branch memory", () => {
    expect(validateProposal(good, ctx({ ticketExists: false })).errors.join()).toMatch(/not in DEL memory/);
  });
  it("rejects an answer bound to a different ticket", () => {
    const r = validateProposal(good, ctx({ answerTicketId: "2026-Nov-TKT-90002" }));
    expect(r.errors.join()).toMatch(/belongs to/);
  });
  it("rejects a quote that is not in the answer (hallucinated fact)", () => {
    const r = validateProposal({ ...good, quote: "Rahul will bring it on Friday" }, ctx());
    expect(r.errors.join()).toMatch(/quote is not found/);
  });
  it("accepts quote with different punctuation/case", () => {
    expect(validateProposal({ ...good, quote: "MOTOR KA PART CHAHIYE ravi sir" }, ctx()).ok).toBe(true);
  });
  it("rejects facts without an answer", () => {
    const r = validateProposal({ ...good, answer_id: null, quote: null }, ctx({ answerText: null }));
    expect(r.ok).toBe(false);
  });
  it("allows a no_answer verdict without facts", () => {
    const r = validateProposal({ branch: "DEL", ticket_id: T, verdict: "no_answer",
      summary: "No answer to the 10-Dec question.", next_action: "Ask again", answer_id: null }, ctx({ answerText: null }));
    expect(r).toEqual({ ok: true, errors: [] });
  });
  it("rejects invented status values and bad dates", () => {
    const r = validateProposal({ ...good, status: "almost done", promised_date: "2026-13-40" }, ctx());
    expect(r.errors.length).toBeGreaterThanOrEqual(2);
  });
  it("rejects a promised date before the answer", () => {
    expect(validateProposal({ ...good, promised_date: "2026-12-01", summary: "x 01" }, ctx()).errors.join()).toMatch(/before the answer/);
  });
  it("rejects summaries that mention other tickets", () => {
    const r = validateProposal({ ...good, summary: good.summary + " Same as 2026-Nov-TKT-90002." }, ctx());
    expect(r.errors.join()).toMatch(/other tickets/);
  });
});

describe("validateQuestions", () => {
  const existing = new Set([T, "2026-Sep-TKT-90003", "2026-Feb-TKT-90004"]);
  const base = { branch: "DEL", existing, askedToday: 0, cap: 2, triesByTicket: new Map([["2026-Feb-TKT-90004", 3]]), maxTries: 3 };
  it("enforces cap, max tries, membership and duplicates", () => {
    const r = validateQuestions([
      { ticket_id: T, question: "Was the motor checked by the mechanical team?" },
      { ticket_id: T, question: "Duplicate question about the same ticket?" },
      { ticket_id: "2026-Feb-TKT-90004", question: "What part is still pending and by when?" },
      { ticket_id: "2026-Jan-TKT-99999", question: "Ticket from another branch, pending what?" },
      { ticket_id: "2026-Sep-TKT-90003", question: "Daily vs CRM disagree on control box, which is right?" },
      { ticket_id: "2026-Sep-TKT-90003", question: "Over the cap question should be rejected?" },
    ], base);
    expect(r.accepted.map((q) => q.ticket_id)).toEqual([T, "2026-Sep-TKT-90003"]);
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "duplicate ticket in this batch", "max tries reached - escalate instead", "not in DEL memory", "duplicate ticket in this batch",
    ]);
  });
  it("a follow-up on a ticket already asked today does not use the daily cap", () => {
    const full = { ...base, askedToday: 2, askedTodayTickets: new Set([T, "2026-Sep-TKT-90003"]) };
    const r = validateQuestions([
      { ticket_id: T, question: "Follow-up: who is getting the motor part, and by when?" },
      { ticket_id: "2026-Feb-TKT-90004", question: "A new ticket when the cap is already used up?" },
    ], { ...full, triesByTicket: new Map() });
    expect(r.accepted.map((q) => q.ticket_id)).toEqual([T]);
    expect(r.rejected.map((x) => x.reason)).toEqual(["daily cap of 2 reached"]);
  });
  it("checks the pre-filled remark of a Tuesday row", () => {
    const r = validateQuestions([
      { ticket_id: T, question: "Is this still right: control box sent for repair, back by Friday?", prefill: "Control box sent for repair, back by Friday" },
      { ticket_id: "2026-Sep-TKT-90003", question: "Is this still right for the control box job?", prefill: "short" },
    ], { ...base, cap: 5 });
    expect(r.accepted.map((q) => q.ticket_id)).toEqual([T]);
    expect(r.rejected.map((x) => x.reason)).toEqual(["prefill must be 8-300 characters"]);
    const other = validateQuestions([{ ticket_id: T, question: "Is this still right for this machine?", prefill: "Same as 2026-Sep-TKT-90003, part pending" }], { ...base, cap: 5 });
    expect(other.rejected[0].reason).toBe("prefill mentions another ticket");
  });
});

describe("validatePlaybookNote", () => {
  const ok = { category: "phrase_meaning", note: "When the coordinator says 'dekh rahe hain' it usually means nobody has been assigned yet." };
  it("accepts a general lesson", () => expect(validatePlaybookNote(ok, 0, false).ok).toBe(true));
  it("rejects ticket ids", () => {
    expect(validatePlaybookNote({ ...ok, note: ok.note + " See 2026-Nov-TKT-90001" }, 0, false).errors.join()).toMatch(/no ticket ids/);
  });
  it("rejects bad category and too short notes", () => {
    expect(validatePlaybookNote({ category: "gossip", note: "short" }, 0, false).errors.length).toBe(2);
  });
  it("is capped, but a replacement is allowed when full", () => {
    expect(validatePlaybookNote(ok, PLAYBOOK_MAX_NOTES, false).ok).toBe(false);
    expect(validatePlaybookNote(ok, PLAYBOOK_MAX_NOTES, true).ok).toBe(true);
  });
});

describe("validatePerson", () => {
  const answer = "Haan, Rocky ko bol dunga, woh machine leke chala jayega";
  const p = { name: "Rocky", role: "Engineer", aliases: ["रॉकी"], answer_id: 3, quote: "Rocky ko bol dunga" };
  it("accepts a person whose name is in a quoted answer", () => {
    expect(validatePerson(p, { fromAdmin: false, answerText: answer }).ok).toBe(true);
  });
  it("rejects a quote that is not in the answer", () => {
    expect(validatePerson({ ...p, quote: "Rocky is our senior engineer" }, { fromAdmin: false, answerText: answer }).errors.join()).toMatch(/not found/);
  });
  it("rejects a quote that does not contain the name", () => {
    expect(validatePerson({ ...p, name: "Sameer", aliases: [] }, { fromAdmin: false, answerText: answer }).errors.join()).toMatch(/contain the person's name/);
  });
  it("rejects an agent proposal without an answer, but trusts admin", () => {
    expect(validatePerson({ ...p, answer_id: null, quote: null }, { fromAdmin: false, answerText: null }).ok).toBe(false);
    expect(validatePerson({ name: "Alex", role: "Customer contact" }, { fromAdmin: true }).ok).toBe(true);
  });
  it("rejects invented roles", () => {
    expect(validatePerson({ ...p, role: "Boss" }, { fromAdmin: false, answerText: answer }).ok).toBe(false);
  });
});

describe("validateWorkspace", () => {
  const c = { branch: "DEL", ticketExists: true };
  const w = { ticket_id: T, status: "clarifying", slots: { what: { value: "motor part", message_ids: [41] }, who: { value: "Ravi", message_ids: [42] }, when: { value: null, message_ids: [] } },
    open_issues: "date not given yet", next_move: "ask by when the part comes" };
  it("accepts a draft whose values cite messages", () => expect(validateWorkspace(w, c)).toEqual({ ok: true, errors: [] }));
  it("rejects a value without message ids", () => {
    expect(validateWorkspace({ ...w, slots: { when: { value: "Friday", message_ids: [] } } }, c).errors.join()).toMatch(/needs the coordinator message ids/);
  });
  it("rejects unknown slots, statuses and tickets", () => {
    const r = validateWorkspace({ ...w, status: "done", slots: { price: { value: "5000", message_ids: [1] } } }, { ...c, ticketExists: false });
    expect(r.errors.length).toBe(3);
  });
  it("rejects mentions of other tickets", () => {
    expect(validateWorkspace({ ...w, next_move: "same as 2026-Nov-TKT-90002" }, c).errors.join()).toMatch(/other tickets/);
  });
});

describe("normalize", () => {
  it("handles Devanagari", () => {
    expect(normalize("मोटर का पार्ट, सोमवार!")).toBe("मोटर का पार्ट सोमवार");
  });
});

describe("confirmed remark and machine counts", () => {
  const ctx = { branch: "DEL", ticketExists: true, today: "2026-12-11", answerText: "Sab 10 machine Wednesday ko ho gayi, customer sign off baaki, Friday tak close", answerTicketId: T, answerDate: "2026-12-11" };
  const base = { branch: "DEL", ticket_id: T, answer_id: 1, verdict: "clear", status: "Progress", summary: "All 10 done, sign-off pending.",
    next_action: "Check CRM close on Friday", quote: "Sab 10 machine Wednesday ko ho gayi" } as const;
  it("accepts a confirmed remark with machine counts backed by his answer", () => {
    expect(validateProposal({ ...base, confirmed_remark: "All 10 machines done Wed; customer sign-off pending; close by Fri", machines_total: 10, machines_done: 10 }, ctx).ok).toBe(true);
  });
  it("accepts a coordinator status from the fixed list, backed by his answer, and rejects anything else", () => {
    expect(validateProposal({ ...base, remark_status: "Work in progress" }, ctx).ok).toBe(true);
    expect(validateProposal({ ...base, remark_status: "Almost done" }, ctx).errors.join()).toMatch(/remark_status must be one of/);
    const r = validateProposal({ ...base, answer_id: null, verdict: "no_answer", quote: null, status: null, remark_status: "Closed" }, { ...ctx, answerText: null, answerTicketId: null });
    expect(r.errors.join()).toMatch(/needs the coordinator's answer/);
  });
  it("rejects a confirmed remark without his answer", () => {
    const r = validateProposal({ ...base, answer_id: null, verdict: "no_answer", quote: null, status: null, confirmed_remark: "All done, closing Friday" }, { ...ctx, answerText: null, answerTicketId: null });
    expect(r.errors.join()).toMatch(/needs the coordinator's answer/);
  });
  it("rejects more machines done than on the ticket, and odd counts", () => {
    expect(validateProposal({ ...base, machines_total: 10, machines_done: 12 }, ctx).errors.join()).toMatch(/cannot be more/);
    expect(validateProposal({ ...base, machines_total: 2.5 }, ctx).errors.join()).toMatch(/whole number/);
  });
  it("keeps the confirmed remark short and about this ticket", () => {
    expect(validateProposal({ ...base, confirmed_remark: "ok" }, ctx).errors.join()).toMatch(/8-200/);
    expect(validateProposal({ ...base, confirmed_remark: "Same as 2026-Sep-TKT-90003, closing Friday" }, ctx).errors.join()).toMatch(/other tickets/);
  });
});
