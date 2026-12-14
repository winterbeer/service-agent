# Cloud setup: Claude runs in the cloud, no PC

The agent's brain is a Claude Code cloud session started by claude.ai **scheduled tasks** (a plan with scheduled tasks,
subscription usage, no API key, no PC, no GitHub). Cloudflare starts the review session the moment the coordinator presses Submit.

| Task | Starts | Model | What it does |
|---|---|---|---|
| Service record DEL | every day 20:30 IST (schedule) | Sonnet | reads the Northtown sheet, records the day in memory, asks nothing |
| Service weekly DEL | Saturday 09:30 IST (schedule) | Opus | reads the week, opens the question table, Saturday 09:30 to Tuesday 19:00 (pre-filled where the sheet is clear) |
| Service review | API trigger (Cloudflare calls it) | Opus | reviews a submission in ~2 min, adds follow-ups, sends the weekly report when done |

One "Service review" task serves every branch: the branch comes in the trigger text. Limits: 30 starts per hour per
task, 100 per hour per account.

## One-time steps (your own account, nobody else)

The tasks run on the account this Claude Code is logged into. No GitHub: the cloud session gets the agent's
instructions and the sheet script from the memory server (`get_instructions`).

1. **Memory connector** (you, in the browser): claude.ai → Customize → Connectors → Add custom connector.
   Name `Service-Memory`, URL `https://service-followup-agent.<your-subdomain>.workers.dev/mcp/<MCP_SECRET>` (MCP_SECRET:
   keep it in a local secrets file, never commit it). Connect Google Drive too.
2. **Tasks**: Claude Code creates them from this session (RemoteTrigger), with connectors Service-Memory + Google-Drive.
   Prompt of each: `Branch DEL, task=<record|weekly>. First call get_instructions (Service memory connector) and follow skill_md.`
   The review task's prompt takes branch and task from the routine-fire-payload block.
3. **Start link for the review task** (you, in the browser): open the Service review task at claude.ai/code/routines,
   add an **API** trigger, generate the token (shown once). Put `ROUTINE_FIRE_URL=...` and `ROUTINE_TOKEN=...` in
   a local secrets file (never committed); Claude Code loads them into Cloudflare (`wrangler secret put`) without printing them.
   Until then the Worker does not start sessions; answers wait safely.

If scheduled tasks are ever switched off for the organization (Organization settings → Capabilities → Remote
sessions), the tasks stop: they belong to this one account.

## How a week runs

1. Saturday 09:30 the weekly task opens the table on the coordinator's page (open until Tuesday 19:00 IST; after that Submit is refused and his page says "closed, next round Saturday 9:30"), then ends.
2. He fills rows (tick **Correct** on suggested remarks, or write), submits some now and some later.
3. Each Submit: the Worker starts Service review. His page shows "Starting the assistant…", then "reviewing" with a
   timer. Follow-up rows appear in the same table.
4. When every row (follow-ups included) is answered and reviewed, the review session sends the weekly report to the
   management link. He has no button to send it; the server refuses the report while any row is unanswered.
5. If the report is still not sent by the Tuesday 19:00 close, the Worker's 5-minute cron starts a `finalize`
   session: the report goes out with what is known, unanswered tickets in red.
6. A report sent before he really answered can be taken back: admin POST `/admin/<ADMIN_SECRET>/<BRANCH>/reopen-week`
   with form field `confirm=<BRANCH>` hides it from management (kept as 'withdrawn') and reopens the unanswered rows
   until the coming Tuesday 19:00 IST.

The admin page (`/admin/<ADMIN_SECRET>/DEL`) shows the last start (OK / FAILED and the session link).
