# Service Follow-up Agent - notes for Claude Code

Read README.md first. It has the architecture, memory design, deploy steps and daily rhythm.
CLOUD_SETUP.md: the claude.ai scheduled tasks (record / weekly / review) that run the agent with no PC.

## Layout
- `worker/` Cloudflare Worker (TypeScript, Workers FREE plan only - do not add paid features)
  - `src/index.ts` routes: `/mcp/<MCP_SECRET>`, `/v/<BRANCH>/<token>` (voice page), `/admin/<ADMIN_SECRET>`, `/m/<MGMT_SECRET>`
  - `src/branch-do.ts` one SQLite Durable Object per branch (memory). `guard()` enforces branch isolation.
  - `src/validator.ts` pure rules: Claude proposes, this decides. Every change here needs a test.
  - `src/mcp.ts` hand-rolled stateless MCP server (JSON-RPC over POST) and tool schemas (28 tools, incl. `get_instructions` (bundled skill + run_checks.py for cloud runs, no GitHub), `open_week`/`weekly_preview`/`save_weekly_report` for the weekly table, `form_wait`/`review_done` for table rounds, `chat_*`, `get_chat`, `save_workspace`, `record_chat_answer` for the live hour)
  - `src/pages.ts` coordinator chat page (live hour; polls `/api/chat`) + admin HTML (reports, review queue, people, playbook)
    + management page `/m/<MGMT_SECRET>` (latest weekly report per branch, week-by-week metrics, every past week at
    `/m/<MGMT_SECRET>/<BRANCH>/<id>`, daily notes). Weekly reports are frozen in `weekly_reports` (data + metrics JSON). `save_report` sends at once but only after
    `reviewGaps()` is empty (chat ended, answers judged, every ticket asked in chat today has a verdict).
  - Live hour: a Claude session (not the API) loops `chat_wait` (long-poll inside the DO, max 25 s) -> `chat_send`.
    Chat answers are built server-side from the coordinator's stored messages, never from text the agent supplies.
    His page shows live status from the DO: ✓✓ once `chat_wait` hands his message over (`read_up_to`), and
    "typing… Ns" while no `chat_wait` is open (`agent_state`). True token streaming is impossible: a tool call
    only arrives complete. The page reports its own request time (`?rtt=`), shown on the admin page.
  - Two memory tiers per branch: ticket memory (facts, validator-gated) and `workspaces` (per-ticket unconfirmed drafts,
    3-day TTL, every value must cite coordinator message ids; cleared on commit/escalate/archive/stage change).
  - One confirmed remark per ticket: `propose_update` sets `confirmed_remark` (+ `promised_date` = expected close,
    `machines_total/done`), quote-gated like other facts. `sync_tickets` stores the sheet story (`daily_story`,
    `last_seen_on_sheet`, `quantity`) and marks the remark `remark_stale` when the sheet shows the ticket again after
    confirmation or CRM changes the stage. New ticket columns are added by `migrate()` (ALTER TABLE) in the DO.
  - `src/weekly.ts` pure weekly-report rules (colours, stage order, metrics), tested in `test/weekly.test.ts`.
  - `src/review.ts` starts a cloud Claude session (claude.ai scheduled task API trigger, secrets ROUTINE_FIRE_URL +
    ROUTINE_TOKEN) on Submit, after `review_done` if more came in, and from the 5-minute cron (failed start, silent
    session, weekly deadline -> finalize). One session at a time per branch (`claimReview`).
  - `schema/control.sql` D1 tables + Northtown seed data
- `skill/service-followup/` the Claude skill + `scripts/run_checks.py` (deterministic sheet checks: CRM cross-check,
  `day_sheet` of the latest day, `previous_day.unfinished`, per-ticket 14-day sheet story, flags incl. DROPPED_FROM_SHEET)
- `tools/make_sample_sheet.py` fictional test workbook; `tools/e2e_test.py` end-to-end test against a running Worker

## Commands (run in worker/)
- `npm install`
- `npm test` - validator unit tests (vitest)
- `npm run typecheck`
- Local run: `npx wrangler dev` needs a Cloudflare login because the AI binding is remote.
  To test without it, copy wrangler.jsonc to a local file without the `"ai"` block and run
  `npx wrangler dev -c <that file>`; put `MCP_SECRET=...`, `ADMIN_SECRET=...` and `MGMT_SECRET=...` in `.dev.vars`.
- `npm run db:init:local` / `npm run db:init` - create D1 tables locally / on Cloudflare
- `npm run deploy`
- E2E: `python3 ../tools/make_sample_sheet.py /tmp/sample.xlsx`, then `python3 ../skill/service-followup/scripts/run_checks.py /tmp/sample.xlsx --branch DEL --out /tmp/checks.json`
  then `python3 ../tools/e2e_test.py http://127.0.0.1:8787 <MCP_SECRET> <ADMIN_SECRET> /tmp/checks.json [<MGMT_SECRET>] [<FAKE_ROUTINE_PORT>]`
  (with a fake port, start dev with `--test-scheduled --var ROUTINE_FIRE_URL:http://127.0.0.1:<port>/fire ROUTINE_TOKEN:e2e-token`)

## Rules
- Wiping a branch's memory: admin POST `/admin/<ADMIN_SECRET>/<BRANCH>/purge` with form field `confirm=<BRANCH>`
  (deletes all of that Durable Object's data). Removing a branch from the registry is a D1 delete, done by hand.
- Reopening a week sent too early: admin POST `/admin/<ADMIN_SECRET>/<BRANCH>/reopen-week` with `confirm=<BRANCH>`
  (withdraws the last weekly report, reopens its unanswered rows until the coming Tuesday 19:00 IST).
- Never commit secrets: `.dev.vars`, real MCP/ADMIN/MGMT secrets, the routine token, voice links, management link.
- Keep branch isolation: every DO method calls `this.guard(branch)`; every MCP tool takes `branch`.
- Facts in memory only come from a confirmed answer with an exact quote (see validator). People added by the agent
  follow the same quote rule; playbook notes may not contain ticket ids.
- The skill is goal-and-judgment based on purpose (emergent planning). Do not turn it back into a rigid checklist.
- Keep the Worker light: free plan has a small CPU limit per request.
- After changing validator or DO logic: `npm test`, `npm run typecheck`, and the E2E test.
