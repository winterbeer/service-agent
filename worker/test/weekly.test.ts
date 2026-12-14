import { describe, it, expect } from "vitest";
import { colourFor, buildWeekly, isCRMOpen, ageOf, nextRoundIST, nextCloseIST, istLabel, type TicketRow } from "../src/weekly";

const D = "2026-12-15"; // a Tuesday
const ok = (promised: string | null, extra: Partial<TicketRow> = {}): TicketRow =>
  ({ ticket_id: "2026-Nov-TKT-90001", stage: "Progress", confirmed_remark: "Motor replaced, trial run Friday", promised_date: promised, ...extra });

describe("colourFor", () => {
  it("green up to 3 days, yellow 4-7, orange 8-30, red beyond", () => {
    expect(colourFor(ok("2026-12-15"), D).colour).toBe("green");
    expect(colourFor(ok("2026-12-18"), D).colour).toBe("green");
    expect(colourFor(ok("2026-12-19"), D).colour).toBe("yellow");
    expect(colourFor(ok("2026-12-22"), D).colour).toBe("yellow");
    expect(colourFor(ok("2026-12-23"), D).colour).toBe("orange");
    expect(colourFor(ok("2027-01-14"), D).colour).toBe("orange");
    expect(colourFor(ok("2027-01-15"), D).colour).toBe("red");
  });
  it("red without a confirmed remark, without a date, when stale, or when the date passed", () => {
    expect(colourFor(ok("2026-12-16", { confirmed_remark: null }), D).why).toBe("no confirmed remark");
    expect(colourFor(ok(null), D).why).toBe("no close date");
    expect(colourFor(ok("2026-12-16", { remark_stale: 1 }), D).why).toBe("remark needs re-confirmation");
    const late = colourFor(ok("2026-12-13"), D);
    expect([late.colour, late.why]).toEqual(["red", "close date passed 2 days ago"]);
  });
});

describe("buildWeekly", () => {
  const t = (id: string, stage: string, created: string, extra: Partial<TicketRow> = {}): TicketRow =>
    ({ ticket_id: id, stage, created, company: "C" + id.slice(-2), ...extra });
  const tickets = [
    t("2026-Nov-TKT-10001", "Progress", "2026-12-10", { confirmed_remark: "Board fitted, test Thursday", promised_date: "2026-12-17" }),
    t("2026-Feb-TKT-10002", "Part Pending", "2026-02-17", { flags: '["DROPPED_FROM_SHEET"]', promise_changes: 2 }),
    t("2026-Oct-TKT-10003", "Progress", "2026-10-01"),
    t("2026-Dec-TKT-10004", "Open", "2026-12-14"),
    t("2026-Dec-TKT-10005", "Ok", "2026-11-30", { confirmed_remark: "All 10 machines done, closing in CRM today", promised_date: "2026-12-15" }),
    t("2026-Dec-TKT-10006", "On daily report, not in CRM list as of 2026-12-07", "2026-12-12"),
  ];
  const r = buildWeekly({
    reportDate: D, tickets, closed: [{ ticket_id: "2026-Sep-TKT-10009", age_days: 40 }, { ticket_id: "2026-Sep-TKT-10010", age_days: 20 }],
    lastWeek: { tickets: [
      { ticket_id: "2026-Sep-TKT-10009", promised_date: "2026-12-12" } as any,
      { ticket_id: "2026-Oct-TKT-10003", promised_date: "2026-12-14" } as any,
      { ticket_id: "2026-Nov-TKT-10001", promised_date: "2026-12-20" } as any,
    ] },
    coordinator: { asked: 5, answered: 4, follow_ups: 1, median_answer_minutes: 12 },
  });
  it("groups by stage in CRM order, oldest first inside a stage", () => {
    expect(r.stages.map((s) => s.stage)).toEqual(["Open", "Progress", "Part Pending", "Ok"]);
    expect(r.stages[1].tickets.map((x) => x.ticket_id)).toEqual(["2026-Oct-TKT-10003", "2026-Nov-TKT-10001"]);
  });
  it("keeps tickets missing from the CRM open list apart", () => {
    expect(r.mismatch.map((x) => x.ticket_id)).toEqual(["2026-Dec-TKT-10006"]);
    expect(r.metrics.open_total).toBe(5);
  });
  it("computes colours, ageing, closures, promises and discipline", () => {
    const m = r.metrics;
    expect(m.by_colour).toEqual({ green: 2, yellow: 0, orange: 0, red: 3 });
    expect(m.by_stage["Progress"]).toEqual({ green: 1, yellow: 0, orange: 0, red: 1, total: 2 });
    expect(m.aging).toEqual({ d0_7: 2, d8_30: 1, d31_90: 1, d90_plus: 1 });
    expect(m.oldest?.ticket_id).toBe("2026-Feb-TKT-10002");
    expect([m.closed_this_week, m.avg_age_at_close]).toEqual([2, 30]);
    expect([m.promises_due, m.promises_kept, m.promise_kept_pct]).toEqual([2, 1, 50]);
    expect([m.slipped_twice, m.ok_not_closed, m.dropped_from_sheet, m.confirmed_pct]).toEqual([1, 1, 1, 40]);
  });
  it("adds the sheet and CRM words when there is no confirmed remark", () => {
    const x = buildWeekly({ reportDate: D, tickets: [t("2026-Oct-TKT-10003", "Progress", "2026-10-01", { daily_status: "Progress", daily_remark: "control box" })],
      closed: [], lastWeek: null, coordinator: { asked: 0, answered: 0, follow_ups: 0, median_answer_minutes: null } });
    expect(x.stages[0].tickets[0].note).toBe("Daily sheet: Progress - control box");
  });
});

describe("helpers", () => {
  it("open means a real CRM stage that is not Closed", () => {
    expect(isCRMOpen("Part Pending")).toBe(true);
    expect(isCRMOpen("Closed")).toBe(false);
    expect(isCRMOpen("Not in CRM open list")).toBe(false);
  });
  it("age counts from the created date to the report date", () => {
    expect(ageOf({ ticket_id: "x", created: "2026-12-01" }, D)).toBe(14);
    expect(ageOf({ ticket_id: "x", created: null, age_days: 9 }, D)).toBe(9);
  });
});

describe("questioning window", () => {
  it("next round is the coming Saturday 09:30 IST", () => {
    // Fri 11 Dec 2026 16:00 IST -> Sat 12 Dec 09:30 IST (04:00Z)
    expect(nextRoundIST(Date.parse("2026-12-11T10:30:00Z"))).toBe("2026-12-12T04:00:00.000Z");
    // Sat 09:00 IST -> same day 09:30
    expect(nextRoundIST(Date.parse("2026-12-12T03:30:00Z"))).toBe("2026-12-12T04:00:00.000Z");
    // Sat 10:00 IST -> next Saturday
    expect(nextRoundIST(Date.parse("2026-12-12T04:30:00Z"))).toBe("2026-12-19T04:00:00.000Z");
    // Tue 15 Dec 20:00 IST -> Sat 19 Dec
    expect(nextRoundIST(Date.parse("2026-12-15T14:30:00Z"))).toBe("2026-12-19T04:00:00.000Z");
    // Fri 23:50 IST (already Fri 18:20 UTC) -> next morning
    expect(nextRoundIST(Date.parse("2026-12-18T18:20:00Z"))).toBe("2026-12-19T04:00:00.000Z");
  });
  it("labels in IST", () => {
    expect(istLabel("2026-12-12T04:00:00.000Z")).toBe("Sat 12 Dec, 9:30 am");
    expect(istLabel("2026-12-15T13:30:00.000Z")).toBe("Tue 15 Dec, 7 pm");
  });
});

describe("answered without a date", () => {
  it("a remark with no date stays red but says who it waits on, not 'no confirmed remark'", () => {
    const t = ok(null, { confirmed_remark: "Quotation sent; customer has not replied yet, Farhan is following up", owner: "Customer", owner_name: "Farhan" });
    const c = colourFor(t, D);
    expect(c.colour).toBe("red");
    expect(c.why).toBe("no close date, waiting on customer");
    const w = buildWeekly({ reportDate: D, tickets: [{ ...t, stage: "Open" }], closed: [], lastWeek: null,
      coordinator: { asked: 1, answered: 1, follow_ups: 1, median_answer_minutes: 5 } });
    expect(w.stages[0].tickets[0].waiting_on).toBe("Customer");
    expect(w.metrics.waiting_on_customer).toBe(1);
    expect(colourFor(ok(null, { owner: "Unknown" }), D).why).toBe("no close date");
  });
});

describe("window close", () => {
  it("is the coming Tuesday 19:00 IST", () => {
    expect(nextCloseIST(Date.parse("2026-12-12T11:30:00Z"))).toBe("2026-12-15T13:30:00.000Z"); // Sat 17:00 IST
    expect(nextCloseIST(Date.parse("2026-12-15T13:00:00Z"))).toBe("2026-12-15T13:30:00.000Z"); // Tue 18:30 IST
    expect(nextCloseIST(Date.parse("2026-12-15T14:00:00Z"))).toBe("2026-12-22T13:30:00.000Z"); // Tue 19:30 IST
  });
});

describe("coordinator status column", () => {
  it("carries his category to the report and counts every ticket by it", () => {
    const tickets = [
      ok("2026-12-16", { ticket_id: "2026-Dec-TKT-1", stage: "Open", remark_status: "Closed" }),
      ok(null, { ticket_id: "2026-Dec-TKT-2", stage: "Part Pending", remark_status: "Part pending" }),
      ok(null, { ticket_id: "2026-Dec-TKT-3", stage: "Progress", confirmed_remark: null }),
      ok(null, { ticket_id: "2026-Dec-TKT-4", stage: "Not in CRM open list", remark_status: "Closed" }),
    ];
    const w = buildWeekly({ reportDate: D, tickets, closed: [], lastWeek: null, coordinator: { asked: 4, answered: 3, follow_ups: 0, median_answer_minutes: 3 } });
    const all = [...w.stages.flatMap((g) => g.tickets), ...w.mismatch];
    expect(all.find((t) => t.ticket_id.endsWith("-1"))!.remark_status).toBe("Closed");
    expect(all.find((t) => t.ticket_id.endsWith("-3"))!.remark_status).toBeNull();
    expect(w.metrics.by_remark_status).toEqual({ "Closed": 2, "Part pending": 1, "Not answered": 1 });
  });
});

describe("report by coordinator status", () => {
  const coord = { asked: 4, answered: 4, follow_ups: 0, median_answer_minutes: 3 };
  it("groups every ticket by his status, oldest first, with his words and what the team says", () => {
    const tickets = [
      ok("2026-12-18", { ticket_id: "2026-Dec-TKT-1", stage: "Open", remark_status: "Work in progress", age_days: 5, last_answer: "Deepak sir working, Friday close" }),
      ok(null, { ticket_id: "2026-Dec-TKT-2", stage: "Open", remark_status: "Part pending", age_days: 40, pending_item: "solenoid", owner_name: "Arjun",
        daily_date: "2026-12-11", daily_status: "Progress", daily_remark: "part awaited", crm_remark: "solenoid ordered" }),
      ok(null, { ticket_id: "2026-Dec-TKT-3", stage: "Progress", remark_status: "Part pending", age_days: 90 }),
      ok(null, { ticket_id: "2026-Dec-TKT-4", stage: "Not in CRM open list", remark_status: "Closed", age_days: 3 }),
    ];
    const w = buildWeekly({ reportDate: D, tickets, closed: [], lastWeek: null, coordinator: coord });
    expect(w.groups.map((g) => g.status)).toEqual(["Closed", "Work in progress", "Part pending"]);
    expect(w.groups[2].tickets.map((t) => t.ticket_id)).toEqual(["2026-Dec-TKT-3", "2026-Dec-TKT-2"]);
    const pp = w.groups[2].tickets[1];
    expect(pp.pending).toBe("solenoid with Arjun");
    expect(pp.sheet).toBe("2026-12-11: Progress - part awaited");
    expect(pp.crm_remark).toBe("solenoid ordered");
    expect(pp.close_note).toBe("no date");
    const wip = w.groups[1].tickets[0];
    expect(wip.his_words).toBe("Deepak sir working, Friday close");
    expect(wip.close_note).toBe("in 3 days");
    expect(w.groups[0].tickets[0].in_crm_open).toBe(false);
    const m: any = w.metrics;
    expect([m.rs_total, m.rs_closed, m.rs_open, m.rs_closing7]).toEqual([4, 1, 3, 1]);
    expect(m.by_rs["Part pending"]).toMatchObject({ tickets: 2, closing7: 0, oldest: 90 });
  });
  it("promises are grouped by the status he gave, and kept when CRM closed it or he now says Closed", () => {
    const lastWeek = { tickets: [
      { ticket_id: "2026-Dec-TKT-1", promised_date: "2026-12-14", remark_status: "Work in progress" },
      { ticket_id: "2026-Dec-TKT-2", promised_date: "2026-12-13", remark_status: "Work in progress" },
      { ticket_id: "2026-Dec-TKT-5", promised_date: "2026-12-12", remark_status: "Part pending" },
    ] as any };
    const tickets = [
      ok(null, { ticket_id: "2026-Dec-TKT-1", stage: "Open", remark_status: "Closed" }),
      ok(null, { ticket_id: "2026-Dec-TKT-2", stage: "Open", remark_status: "Work in progress" }),
    ];   // TKT-5 is no longer open in CRM
    const m: any = buildWeekly({ reportDate: D, tickets, closed: [], lastWeek, coordinator: coord }).metrics;
    expect(m.by_rs["Work in progress"]).toMatchObject({ promises_due: 2, promises_kept: 1 });
    expect(m.by_rs["Part pending"]).toMatchObject({ promises_due: 1, promises_kept: 1 });
    expect([m.rs_promises_due, m.rs_promises_kept]).toEqual([3, 2]);
  });
});
