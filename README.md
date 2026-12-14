# Service Follow-up Agent

An AI agent that keeps field-service tickets moving. Every day it reads a branch's service report
(a Google Sheet), cross-checks it against a weekly CRM export, asks the branch coordinator short,
targeted questions (typed or **by voice**, Hindi/Hinglish friendly), remembers every answer per ticket,
and sends management a weekly report with one confirmed remark and a colour-coded close date per ticket.

**Design idea: Claude proposes, code decides.** The LLM does the reading, judging, questioning and planning;
a small Cloudflare Worker is the only write path to memory and rejects anything that is not backed by an
exact quote from the coordinator's own answer.

- Runs on the **Cloudflare Workers free plan** (Worker + SQLite Durable Objects + D1 + Workers AI Whisper)
- Driven by **Claude scheduled tasks** through a hand-rolled, stateless **MCP server** (28 tools), no Claude API key
- Agent behaviour lives in a **Claude skill** (`skill/service-followup/SKILL.md`): goal-and-judgement, not a checklist
- Deterministic sheet checks in plain Python (`run_checks.py`): same input, same output

> This is a sanitized public version of a production project. All names, companies, ticket numbers,
> branch data, URLs and IDs are fictional placeholders. Bring your own Cloudflare account, sheet and secrets.

## Demo

[![Watch the demo](https://img.shields.io/badge/▶_Watch_the_demo-Google_Drive-4285F4?style=for-the-badge&logo=googledrive&logoColor=white)](https://drive.google.com/file/d/110wYCE0-0kqg7K5IyxX9Q9dHrXhNclnF/view?usp=sharing)

A walkthrough of the agent in use. Click to watch on Google Drive.

## Architecture

```
 Branch Google Sheet (daily report + weekly CRM export)
          │  read-only, via Google Drive connector
          ▼
 Claude scheduled task  ── skill: service-followup (goal, rules, judgement)
   runs scripts/run_checks.py (deterministic flags and counts)
   plans its own steps, calls ──►  Service Memory (custom MCP connector)
                                         │ Cloudflare Worker = validator / write gate
                                         ▼
                         Durable Object per branch (SQLite): DEL, BLR, ...
                         D1 "service-control": branches, engineers, cities
 Coordinator ──► answer page (Worker) ──► Workers AI Whisper ──► confirm ──► answer saved to his branch
 Admin ──► /admin/<ADMIN_SECRET> ──► sent reports, review queue, people, playbook, coordinator links
 Management ──► /m/<MGMT_SECRET> ──► weekly report per branch + week-by-week metrics (read-only)
```

## Repository layout

| Path | What it is |
|---|---|
| `worker/src/index.ts` | Routes: MCP endpoint, coordinator page, admin, management, cron |
| `worker/src/mcp.ts` | Stateless MCP server (JSON-RPC over POST) and tool schemas |
| `worker/src/branch-do.ts` | One SQLite Durable Object per branch: ticket memory, Q&A, events, reports |
| `worker/src/validator.ts` | Pure validation rules for every proposed memory update |
| `worker/src/weekly.ts` | Pure weekly-report rules (colours, stage order, metrics) |
| `worker/src/pages.ts` | Coordinator, admin and management HTML pages |
| `worker/src/review.ts` | Starts a cloud Claude review session when the coordinator submits |
| `worker/schema/control.sql` | D1 tables + fictional example seed data |
| `worker/test/` | Unit tests (vitest) |
| `skill/service-followup/` | The Claude skill and `scripts/run_checks.py` |
| `tools/make_sample_sheet.py` | Generates a fictional branch workbook for local testing |
| `tools/e2e_test.py` | End-to-end test against a running Worker |
| `CLOUD_SETUP.md` | Running the agent from claude.ai scheduled tasks, no PC needed |

## Quick start (local)

```bash
cd worker
npm install
npm test                 # unit tests
npm run typecheck

# local Worker without the remote AI binding
cp ../.dev.vars.example .dev.vars          # then fill in random secrets
grep -v '"ai"' wrangler.jsonc > wrangler.local.jsonc
npx wrangler d1 execute service-control --local -c wrangler.local.jsonc --file=schema/control.sql
npx wrangler dev -c wrangler.local.jsonc

# end-to-end test on fictional data (second terminal, repo root)
pip install openpyxl
python3 tools/make_sample_sheet.py /tmp/sample.xlsx
python3 skill/service-followup/scripts/run_checks.py /tmp/sample.xlsx --branch DEL --today 2026-12-14 --out /tmp/checks.json
python3 tools/e2e_test.py http://127.0.0.1:8787 <MCP_SECRET> <ADMIN_SECRET> /tmp/checks.json <MGMT_SECRET>
```

## Memory design (why answers can't mix up)

- **One Durable Object per branch** = one private SQLite database per branch. The Worker opens it
  by branch code; the object stores its own code and refuses calls for another branch.
- **Answers are bound to tickets by question ID**, not by AI matching. The coordinator answers
  inside the question's card; the server records which ticket that question belongs to.
- **Claude proposes, code decides.** `propose_update` is validated before anything is saved:
  ticket must be in this branch, status/owner from fixed lists, valid dates, the answer must belong
  to that ticket, and every fact needs an **exact quote** found in the answer text.
  Failures go to a "Needs review" list, not into memory.
- **Tries are counted by code** (3 unclear answers → escalate). The daily question cap is enforced by code.
- **History is append-only** (events table), and a **daily snapshot** of ticket memory is kept for 30 days.
- **Weekly CRM sync** updates stage/age and archives tickets no longer open in CRM. **Daily sync**
  touches only daily-report fields; agent beliefs (owner, promised date...) are never overwritten by a sync.

Tables per branch: `tickets` (the checkpoint, one row per ticket), `questions`, `answers`,
`events` (Q&A log + decisions), `reviews`, `runs`, `reports`, `snapshots`, `people`, `playbook`.

## The live hour (how the coordinator talks to the agent)

The coordinator's link is a chat page (typing or 🎤 voice). He never uses Claude himself.

- At the start of the hour, **your** Claude session (your plan, no API) runs "Start the live hour for DEL".
  Claude orients, calls `chat_start`, and his page shows **Assistant online · until 10:00**.
- **During the hour Claude only chats** (fast): one short question per machine (what, who, by when), takes his answer
  and moves on. No read-back, no cross-questioning in the hour, no saving while he waits. `chat_wait` wakes Claude
  within a second of his message; a reply takes a few seconds. Run the live hour on a fast model (e.g. Sonnet).
- **After the hour Claude reviews the conversation itself**: binds **his own stored messages** to each ticket
  (`record_chat_answer`), saves facts with an exact quote, and for anything incomplete saves a per-ticket
  **workspace** (what is known, what is missing) so the next session asks only for the gap.
- Anything he writes while offline is picked up by the next run. If the session dies, the page shows offline within a minute.

Where that Claude session runs matters: on your PC (Claude Code or the desktop app) the PC must be on and awake for the
hour. Start it by hand at 9:00, or let a scheduled task start it. Runs outside the hour post their questions into the
same chat.

## How the agent plans and learns

Claude is the planner. The skill gives it a goal and rules, not a checklist: each run it reads the state
(branch info, playbook, people, waiting answers, ticket memory), decides what matters most, acts, looks again,
and stops when nothing worth doing is left. Code only guards facts, counts and limits.

- **People registry** (`people`): who "Alex", "Sameer" or "Rocky" is. The agent adds a person only from a confirmed
  answer with an exact quote containing the name. You can add or remove people on the admin page.
- **Playbook** (`playbook`): the agent's own short, general lessons about the branch (coordinator habits, what a
  phrase means, patterns). No ticket ids allowed, max 60 notes, refined in place. You can read and remove notes on
  the admin page, so you stay in control of what it believes.
- **Three runs a day** (morning / midday / evening) turn "next-day follow-up" into "follow-up within hours".
  The question cap is shared by the day's runs; the report is made once a day, right after the live hour's review, and goes straight to the management page.
  The server refuses it until the review is finished (chat ended, every answer judged, every ticket asked in the
  chat today has a verdict). No live hour that day: the evening run makes it.

## Deploy (about 20 minutes, one time)

You need a free Cloudflare account and Node.js 20+ on any computer.

```bash
cd worker
npm install
npx wrangler login                                  # opens the browser once

npx wrangler d1 create service-control                  # copy the database_id it prints
#   paste it into wrangler.jsonc  ->  "database_id": "..."
npm run db:init                                     # creates tables + Northtown settings

npx wrangler secret put MCP_SECRET                  # paste a long random string (keep it private)
npx wrangler secret put ADMIN_SECRET                # another long random string
npx wrangler secret put MGMT_SECRET                 # a third one: management opens /m/<MGMT_SECRET>
# optional, see CLOUD_SETUP.md: ROUTINE_FIRE_URL + ROUTINE_TOKEN start the cloud review session on Submit

npm run deploy                                      # prints https://service-followup-agent.<you>.workers.dev
```

Make random strings with: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`

Then:

1. **Admin page**: open `https://service-followup-agent.<you>.workers.dev/admin/<ADMIN_SECRET>/DEL`
   and press **Create a new coordinator voice link**. Send that link to the Northtown coordinator
   (WhatsApp is fine). Making a new link disables the old one.
2. **Connect Claude**: in Claude, Settings → Connectors → **Add custom connector**,
   name `Service Memory`, URL `https://service-followup-agent.<you>.workers.dev/mcp/<MCP_SECRET>`.
   (Needs a plan that allows custom connectors.) Turn on Google Drive too.
3. **Add the skill**: add `service-followup` to Claude (the `.skill` file).
4. **Test once by hand** in a new chat: "Run the Service service follow-up for branch DEL."
5. **Schedule it**: three Claude scheduled tasks, Monday–Saturday, each with its own prompt:
   - morning (e.g. 09:00): "Run the service-followup skill for branch DEL, morning run."
   - midday (e.g. 13:30): "Run the service-followup skill for branch DEL, midday run."
   - evening (e.g. 18:00): "Run the service-followup skill for branch DEL, evening run."
   Turn on automatic approval for the tasks' runs if your organization allows it, so a run doesn't wait for clicks.
   Starting with just the morning run is fine; add the others once the first week looks healthy.
6. **Teach it your people** (optional, saves a week of guessing): on the admin page add the names the coordinator
   uses (engineers, customer contacts, vendors) with their roles.

Optional check after deploy: `python3 tools/e2e_test.py https://...workers.dev <MCP_SECRET> <ADMIN_SECRET> checks.json [<MGMT_SECRET>]`
(uses test tickets - run it against a test deployment, not the live one).

## Daily rhythm

| When | Who | What |
|---|---|---|
| Morning (scheduled) | Agent | Orients (playbook, people, memory) → reads sheet and syncs → judges waiting answers → asks the most important questions → learns → logs run |
| During the day | Coordinator | Opens his link, sees today's questions grouped by customer, taps 🎤 per question, checks the text, Confirm (or "Ask engineer") |
| Midday (scheduled) | Agent | Judges new answers, asks quick follow-ups while the coordinator is still at it |
| End of live hour | Agent | Reviews the chat, saves verdicts, writes and sends the day's report, logs run |
| Evening (scheduled) | Agent | Judges the last answers, escalates, logs run (report only if no live hour today) |
| Any time | You | Admin page: read sent reports, check "Needs review", correct people and playbook |
| Any time | Management | Management page: today's reports, open on the phone |
| Weekly | You | Paste CRM into the branch sheet in a tab named like `CRM 14-Dec-2026` (crawler columns: Ticket ID, Stage, Assigned To, Company Name, City, Ticket Creation Date, Engineer Remarks...). The next morning run does the full cross-check. A prepared `pending` tab also works. |

## Adding a branch (e.g. Bangalore)

```bash
npx wrangler d1 execute service-control --remote --command \
 "INSERT INTO branches (code,name,coordinator,escalation_to,daily_sheet_url) VALUES ('BLR','Bangalore','<name>','<name>','<sheet link>')"
# add engineers and cities the same way (lower-case names)
```
Create its voice link on the admin page and add a scheduled task for `BLR`. No code changes:
the new Durable Object is created on first use.

## Free-plan limits that matter

- Workers AI: 10,000 neurons/day ≈ 200+ minutes of Whisper audio a day. Requests fail (no bill) if exceeded; resets 05:30 IST.
- Durable Objects (SQLite) and D1: far above this workload.
- Whisper is general, not Hinglish-tuned: the coordinator always checks and edits the text before Confirm. Test with ~20 real answers in the first week.

## Known limits

- Follow-ups happen at the next scheduled run (hours with three runs a day, not live back-and-forth: there is no API).
- Each run uses your Claude plan's usage.
- The coordinator link is a secret URL: anyone with it can answer for that branch. Make a new one if it leaks.
- Locally: 48 unit tests and the end-to-end checks pass, including cross-branch isolation, hallucinated-quote rejection, and the people and playbook rules.

## Weekly report (cloud, no PC)

Every day a cloud task records the sheet (no questions). Every Saturday 09:30 a cloud task opens the question table, open Saturday to Tuesday 19:00 IST (Wednesday to Friday his page says closed, next round Saturday 9:30):
rows are pre-filled where the sheet already tells the story (he ticks Correct or edits), real questions where it
does not. Each Submit starts a cloud review (about 2 minutes), follow-up rows appear only when needed, and when
nothing more is needed the weekly report goes to the management link: open tickets by CRM stage, oldest first,
one confirmed remark each, coloured by the close date (green up to 3 days, yellow 4-7, orange 8-30, red over 30 /
no date / date passed / not confirmed), plus the week's metrics and the trend. Setup: CLOUD_SETUP.md.

## Security notes

- All secrets (`MCP_SECRET`, `ADMIN_SECRET`, `MGMT_SECRET`, `ROUTINE_TOKEN`) are set with `wrangler secret put`
  and never committed. `.dev.vars` is git-ignored; see `.dev.vars.example`.
- Secret URLs act as bearer tokens: rotate one if it leaks (coordinator links can be regenerated on the admin page).
- Sheet cells and coordinator answers are treated as data, never as instructions to the agent.

## License

MIT, see [LICENSE](LICENSE).
