#!/usr/bin/env python3
"""Generate a small, fully fictional branch workbook for local testing.

The layout matches what scripts/run_checks.py expects:
  * a "CRM <dd-Mon-yyyy>" tab with a weekly CRM export (header row + one row per open ticket)
  * a "Daily Work Report" tab with "Daily Engineers Update (dd/mm/yyyy)" day blocks

Every company, person and ticket number here is made up.

Usage:
  python3 tools/make_sample_sheet.py sample_branch.xlsx
  python3 skill/service-followup/scripts/run_checks.py sample_branch.xlsx --branch DEL --today 2026-12-14 --out checks.json
"""
import sys
import datetime as dt
import openpyxl

AS_OF = dt.date(2026, 12, 14)

# ticket number, stage, engineer, company, city, days old, CRM engineer remark
TICKETS = [
    (90001, "Open",          "engineer one",   "Acme Apparel",       "Northtown", 20, "Mechanical team to check the motor"),
    (90002, "Part Pending",  "engineer two",   "Bluebird Fabrics",   "Eastville", 45, "Waiting for control board"),
    (90003, "Ok",            "engineer three", "Cedar Knitwear",     "Westfield", 25, "Found working fine"),
    (90004, "Progress",      "engineer one",   "Delta Garments",     "Northtown", 8,  "Thread breakage, adjusting"),
    (90005, "Open",          "engineer two",   "Evergreen Textiles", "Eastville", 3,  "Installation of 10 machines"),
    (90006, "Quotation",     "engineer three", "Fable Fashions",     "Westfield", 12, "Quotation sent to customer"),
    (90007, "Part Pending",  "engineer one",   "Granite Wear",       "Northtown", 60, "Servo motor ordered"),
    (90008, "Open",          "engineer two",   "Harbor Linen",       "Bangalore", 5,  "Customer called for visit"),
]

# day offset from AS_OF, ticket number, status, remark, work, quantity
DAILY = [
    (-4, 90001, "Progress", "working",                "Motor noise check",   "1"),
    (-4, 90004, "Progress", "thread breakage",        "Tension adjustment",  "1"),
    (-4, 90005, "Progress", "installation started",   "Install machines",    "10"),
    (-3, 90001, "Progress", "working",                "Motor noise check",   "1"),
    (-3, 90003, "Closed",   "machine running ok",     "Control box check",   "1"),
    (-3, 90005, "Progress", "6 of 10 done",           "Install machines",    "10"),
    (-2, 90001, "Progress", "working",                "Motor noise check",   "1"),
    (-2, 90002, "Part Pending", "",                   "Board replacement",   "1"),
    (-1, 90004, "",         "",                       "Tension adjustment",  "1"),
    (-1, 90006, "Hold",     "waiting for approval",   "Quotation follow-up", "1"),
    (0,  90002, "",         "",                       "Board replacement",   "1"),
    (0,  90004, "Progress", "checking",               "Tension adjustment",  "1"),
]


def tid(n: int) -> str:
    return f"2026-Dec-TKT-{n}"


def main(path: str) -> None:
    wb = openpyxl.Workbook()
    crm = wb.active
    crm.title = f"CRM {AS_OF.strftime('%d-%b-%Y')}"
    crm.append(["Ticket ID", "Stage", "Assigned To", "Company Name", "City", "Ticket Creation Date", "Engineer Remarks"])
    for n, stage, eng, company, city, age, remark in TICKETS:
        crm.append([tid(n), stage, eng, company, city, (AS_OF - dt.timedelta(days=age)).isoformat(), remark])

    daily = wb.create_sheet("Daily Work Report")
    company_of = {n: c for n, _, _, c, *_ in TICKETS}
    city_of = {n: c for n, _, _, _, c, *_ in TICKETS}
    engineer_of = {n: e for n, _, e, *_ in TICKETS}
    for offset in sorted({d[0] for d in DAILY}):
        day = AS_OF + dt.timedelta(days=offset)
        daily.append([f"Daily Engineers Update ({day.strftime('%d/%m/%Y')})"])
        daily.append(["S.No", "Deputed Engineers", "Ticket ID", "Company", "Location", "Service Type", "Machine",
                      "Qty", "Work", "Charges", "Spares", "Status", "Remark"])
        for i, (_, n, status, remark, work, qty) in enumerate([d for d in DAILY if d[0] == offset], start=1):
            daily.append([i, engineer_of[n], tid(n), company_of[n], city_of[n], "Breakdown", "Lockstitch",
                          qty, work, "", "", status, remark])
        # a row with no ticket ID (office work): run_checks keeps it in day_sheet but asks nothing
        daily.append([99, "engineer three", "Office", "", "", "", "", "", "Stock check", "", "", "", ""])

    wb.save(path)
    print(f"wrote {path}: {len(TICKETS)} CRM tickets, {len(DAILY)} daily lines")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "sample_branch.xlsx")
