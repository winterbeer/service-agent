// A small, stateless MCP server (Streamable HTTP, JSON responses).
// Claude connects to it as a custom connector. Every tool takes `branch` and is
// routed to that branch's Durable Object only.

import { STATUSES, VERDICTS, OWNERS, BRANCH_RE, PLAYBOOK_CATEGORIES, PERSON_ROLES, REMARK_STATUSES } from "./validator";
import { getBranch, todayIST, branchStub } from "./util";
import { fireReview } from "./review";
import SKILL_MD from "../../skill/service-followup/SKILL.md";
import RUN_CHECKS_PY from "../../skill/service-followup/scripts/run_checks.py";

const PROTOCOL = "2025-06-18";
const S = (props: Record<string, unknown>, required: string[]) => ({ type: "object", properties: props, required });
const branchProp = { branch: { type: "string", description: "Branch code, e.g. DEL" } };

export const TOOLS = [
  {
    name: "get_branch_info",
    description: "Settings for one branch: coordinator, escalation person, daily sheet link, daily question cap, max tries, today's date (IST). Call first.",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
  {
    name: "get_instructions",
    description: "Cloud runs start here: returns the agent's full instructions (skill_md: follow it) and the sheet check script (run_checks_py: write it to scripts/run_checks.py and run it as the instructions say).",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
  {
    name: "sync_tickets",
    description: "Load the deterministic ticket facts produced by the check script (run_checks.py) into this branch's memory. mode='weekly' when a new CRM paste was used (updates stage/age and archives tickets no longer open in CRM); mode='daily' updates only daily-report fields and flags. Never send beliefs here.",
    inputSchema: S({
      ...branchProp,
      mode: { type: "string", enum: ["weekly", "daily"] },
      source: { type: "string", description: "e.g. 'CRM paste 2026-12-07' or 'Daily report 2026-12-10'" },
      tickets: { type: "array", items: { type: "object" }, description: "Rows from run_checks.py output, unchanged" },
    }, ["branch", "mode", "source", "tickets"]),
  },
  {
    name: "get_memory",
    description: "Current memory of every active ticket in the branch (one row each: stage, flags, belief, owner, promised date, tries, next action, summary, confirmed_remark + confirmed_at, remark_stale + stale_reason, quantity, machines done/total, last_seen_on_sheet) plus open questions and the count of answers waiting. The full day-by-day sheet story of a ticket is in get_ticket (daily_story).",
    inputSchema: S({ ...branchProp, include_archived: { type: "boolean" } }, ["branch"]),
  },
  {
    name: "get_ticket",
    description: "Full history of one ticket: all questions, answers word for word, and events. Use when an answer needs context.",
    inputSchema: S({ ...branchProp, ticket_id: { type: "string" } }, ["branch", "ticket_id"]),
  },
  {
    name: "get_pending_answers",
    description: "Confirmed coordinator answers not yet processed, each bound to its ticket and question. Also lists open questions from before today that got no answer, and unread_chat: what he wrote on his chat page since you last posted there (bind those with record_chat_answer).",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
  {
    name: "propose_update",
    description: "Propose a memory update for ONE ticket. The server validates and saves it, or sends it to the Needs review list. Facts (status, owner, pending_item, promised_date) need answer_id and an exact quote from that answer. Use verdict 'no_answer' (no answer_id) for questions left unanswered. Tries are counted by the server.",
    inputSchema: S({
      ...branchProp,
      ticket_id: { type: "string" },
      answer_id: { type: ["integer", "null"] },
      verdict: { type: "string", enum: [...VERDICTS] },
      status: { type: ["string", "null"], enum: [...STATUSES, null] },
      owner: { type: ["string", "null"], enum: [...OWNERS, null] },
      owner_name: { type: ["string", "null"], description: "Person named in the answer, e.g. 'Ravi'" },
      pending_item: { type: ["string", "null"] },
      promised_date: { type: ["string", "null"], description: "YYYY-MM-DD, only if the answer gives a date (this is the expected close date the report colours by)" },
      remark_status: { type: ["string", "null"], enum: [...REMARK_STATUSES, null], description: "The plain category management sees in the 'Coordinator status' column, from HIS answer (needs answer_id + quote): Closed (job done), Work in progress, Part pending, Engineer to assign, Quotation pending (waiting for the customer's approval of our quote), Waiting for customer (reply, payment, machine/site not ready), Hold (customer or company put it on hold), Other. Set it on every answer you judge." },
      confirmed_remark: { type: ["string", "null"], description: "The ONE line the report shows for this ticket (8-200 chars): what is really going on, why it is still open, and when it closes, from his answer. Setting it clears 'needs re-confirmation'." },
      machines_total: { type: ["integer", "null"], description: "Machines on this ticket, if he said" },
      machines_done: { type: ["integer", "null"], description: "Machines finished, if he said (not more than machines_total)" },
      quote: { type: ["string", "null"], description: "Exact words from the answer that support the facts" },
      summary: { type: "string", description: "Under 500 chars, rebuilt from the fields and latest answer; mention only this ticket" },
      next_action: { type: "string" },
      next_follow_up: { type: ["string", "null"], description: "YYYY-MM-DD: when to ask again (e.g. the promised date)" },
    }, ["branch", "ticket_id", "verdict", "summary", "next_action"]),
  },
  {
    name: "ask_questions",
    description: "Publish today's questions for the coordinator (new + follow-ups). One per ticket. Server enforces the daily cap and max tries and rejects anything invalid. For the weekly table (Saturday) pass weekly=true: every open ticket may get a row (cap 150).",
    inputSchema: S({
      ...branchProp,
      weekly: { type: "boolean", description: "Weekly table: lifts the daily cap to 150 rows" },
      questions: {
        type: "array",
        items: S({
          ticket_id: { type: "string" },
          question: { type: "string", description: "Short, specific, with the evidence; asks for what is pending, who has it, and by when" },
          evidence: { type: "string" },
          kind: { type: "string", enum: ["new", "follow_up", "date_check", "weekly_confirm"] },
          prefill: { type: "string", description: "Weekly rows where the sheet already tells the story: the remark you drafted (why open + when it closes, 8-300 chars). His page shows it in the answer box with a 'Correct' tick; he ticks or edits it. Leave out where you need his own words." },
        }, ["ticket_id", "question"]),
      },
    }, ["branch", "questions"]),
  },
  {
    name: "escalate",
    description: "Hand a ticket to the branch's escalation person (after max tries, or something only management can resolve). Stops questions on it.",
    inputSchema: S({ ...branchProp, ticket_id: { type: "string" }, reason: { type: "string" } }, ["branch", "ticket_id", "reason"]),
  },
  {
    name: "save_report",
    description: "Save today's management report (Markdown) and send it to management straight away (it shows on the management page). Call it right after your review of the live hour. The server refuses while the review is unfinished (chat still on, answers not judged, a ticket asked in chat today without a verdict) and returns the gaps: fix them and call again. It also rejects ticket IDs not in this branch's memory. A second report on the same day replaces the first.",
    inputSchema: S({ ...branchProp, markdown: { type: "string" } }, ["branch", "markdown"]),
  },
  {
    name: "log_run",
    description: "Record this run: mode, short notes, stats, and key decisions with reasons (the decision log). Call last.",
    inputSchema: S({
      ...branchProp, mode: { type: "string" }, notes: { type: "string" },
      stats: { type: "object" }, decisions: { type: "array", items: { type: "object" } },
    }, ["branch", "mode", "notes"]),
  },
  {
    name: "chat_start",
    description: "Open the live hour: you become the assistant behind the coordinator's chat page. His page shows you as online until the time runs out. Returns messages he left while you were away and the recent conversation. Then loop: chat_wait -> think -> chat_send.",
    inputSchema: S({
      ...branchProp,
      minutes: { type: "integer", description: "How long to stay live, 5-120 (default 60)" },
      greeting: { type: ["string", "null"], description: "First message he sees, short, in his language" },
    }, ["branch"]),
  },
  {
    name: "form_wait",
    description: "Table rounds: wait until the coordinator presses Submit on his answer table (or writes in the message box). Returns at once when he does, else after wait_seconds (max 25); call it again right away. On submit you get the new answers (answer_id, question_id, ticket, question, answer_text): judge them with propose_update, add follow-up rows with ask_questions ONLY where the answer is not enough to act on, then call review_done. His page shows 'reviewing' until then. Also returns remaining_seconds of the session.",
    inputSchema: S({
      ...branchProp,
      after_seq: { type: "integer", description: "form_seq you have already handled (0 at the start; from chat_start/form_wait)" },
      after_message_id: { type: "integer", description: "highest message id already seen (last_message_id from chat_start, then the highest side_messages id)" },
      wait_seconds: { type: "integer", description: "1-25, default 20" },
    }, ["branch", "after_seq", "after_message_id"]),
  },
  {
    name: "review_done",
    description: "Finish the review of a submission. note: one or two short lines for his page (e.g. 'Sab clear, thank you' or '2 machines pe thoda aur chahiye, neeche dekhiye'). If follow-up rows are open his page shows them; if none, it shows 'all done'.",
    inputSchema: S({ ...branchProp, note: { type: ["string", "null"] } }, ["branch"]),
  },
  {
    name: "open_week",
    description: "Saturday 09:30 prep, after ask_questions(weekly=true): opens the weekly table on his page. deadline (ISO date-time, always the coming Tuesday 19:00 IST, e.g. '2026-12-15T19:00:00+05:30'): his window is Saturday-Tuesday; at the deadline his page stops taking answers and a cloud session is started to finalise the report with what is known (unanswered rows go in red).",
    inputSchema: S({ ...branchProp, deadline: { type: "string" } }, ["branch", "deadline"]),
  },
  {
    name: "weekly_preview",
    description: "The weekly management report exactly as it would be sent now: open tickets by CRM stage, oldest first, each with the confirmed remark, close date and colour (computed by the server: green <=3 days, yellow 4-7, orange 8-30, red >30 / no date / not confirmed / date passed), tickets missing from the CRM open list, the week's metrics, and gaps that block sending. Read it and critique it before save_weekly_report.",
    inputSchema: S({ ...branchProp, sheet: { type: ["object", "null"], description: "day_sheet counts from run_checks.py for the week, optional: {visit_lines, status_filled, remark_filled, vague_remarks}" } }, ["branch"]),
  },
  {
    name: "save_weekly_report",
    description: "Freeze the weekly report and send it to the management page (kept permanently, with the week's metrics for the trend). note: your short markdown summary for management at the top (20-3000 chars): what changed this week, the red tickets that need a decision, promises broken, anything odd between the sheet and CRM. Refused while answers are unjudged or a review is open. Closes the weekly table: rows still unanswered go in red.",
    inputSchema: S({ ...branchProp, note: { type: "string" }, sheet: { type: ["object", "null"] } }, ["branch", "note"]),
  },
  {
    name: "chat_wait",
    description: "Wait for the coordinator's next message(s). Returns as soon as he writes, or after wait_seconds (max 25) with no messages. Also returns remaining_seconds of the live hour: when it reaches 0, wrap up with chat_end. Call it again right away when it returns empty.",
    inputSchema: S({
      ...branchProp,
      after_id: { type: "integer", description: "Highest message id you have already seen" },
      wait_seconds: { type: "integer", description: "1-25, default 20" },
    }, ["branch", "after_id"]),
  },
  {
    name: "chat_send",
    description: "Post your reply on the coordinator's chat page. Short, one question at a time, in his language. Pass ticket_id when the message is about one ticket so his page shows which customer it is.",
    inputSchema: S({ ...branchProp, text: { type: "string" }, ticket_id: { type: ["string", "null"] } }, ["branch", "text"]),
  },
  {
    name: "chat_end",
    description: "Close the live hour with a short goodbye and summary. His page then shows you as offline.",
    inputSchema: S({ ...branchProp, text: { type: ["string", "null"] } }, ["branch"]),
  },
  {
    name: "get_chat",
    description: "Read-only: the whole chat of one day (default today, IST) with message ids, roles, via (typed/voice) and ticket ids. For the review run after a live hour; does not put you online.",
    inputSchema: S({ ...branchProp, date: { type: "string", description: "YYYY-MM-DD, default today" } }, ["branch"]),
  },
  {
    name: "save_workspace",
    description: "Checkpoint the in-progress conversation on ONE ticket (unconfirmed draft, never a fact). Save after an exchange that changed what you know: slots what/who/when, each value with the ids of the coordinator's messages it came from; open_issues; next_move. status: asking | clarifying | awaiting_yes | paused (switched to another ticket) | drop (abandon). Drafts expire after 3 days, and clear automatically when committed with record_chat_answer, escalated, archived, or when CRM changes the stage. Read them back from get_memory / chat_start (workspaces_unconfirmed) to resume.",
    inputSchema: S({
      ...branchProp,
      ticket_id: { type: "string" },
      status: { type: "string", enum: ["asking", "clarifying", "awaiting_yes", "paused", "drop"] },
      question_id: { type: ["integer", "null"] },
      slots: {
        type: "object",
        properties: Object.fromEntries(["what", "who", "when"].map((k) => [k, S({
          value: { type: ["string", "null"] }, message_ids: { type: "array", items: { type: "integer" } },
        }, [])])),
      },
      open_issues: { type: ["string", "null"] },
      next_move: { type: ["string", "null"] },
    }, ["branch", "ticket_id", "status"]),
  },
  {
    name: "record_chat_answer",
    description: "Bind what the coordinator said in the chat to one open question (from ask_questions or get_memory open_questions). Give the ids of HIS messages that answer it. Use it in your review after the live hour, not during it. The server builds the answer text from his stored messages. Then judge it with propose_update using the returned answer_id and a quote from answer_text.",
    inputSchema: S({
      ...branchProp,
      question_id: { type: "integer" },
      message_ids: { type: "array", items: { type: "integer" } },
    }, ["branch", "question_id", "message_ids"]),
  },
  {
    name: "get_playbook",
    description: "Your own lessons for this branch from earlier runs (coordinator habits, what phrases mean, patterns, question styles). Read at the start of every run and let it shape your judgment. These are your notes, not facts about tickets. A human can edit them.",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
  {
    name: "save_playbook_note",
    description: "Teach your future runs something general about this branch. Short (15-300 chars), no ticket ids. Use replaces_id to refine or merge an existing note instead of adding a near-duplicate. Only save what you have seen more than once or what the coordinator told you directly.",
    inputSchema: S({
      ...branchProp,
      category: { type: "string", enum: [...PLAYBOOK_CATEGORIES] },
      note: { type: "string" },
      replaces_id: { type: ["integer", "null"], description: "Id of an existing note to rewrite" },
    }, ["branch", "category", "note"]),
  },
  {
    name: "get_people",
    description: "Who is who in this branch: people the answers mention (Alex, Sameer, Rocky...) with role and aliases, plus the branch's engineer names from the registry. Use it to understand an answer before judging it.",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
  {
    name: "save_person",
    description: "Add or update a person after a confirmed answer showed who they are. Needs answer_id and an exact quote from that answer that contains the person's name or alias. Do not guess roles: if the answer does not make it clear, leave the person out.",
    inputSchema: S({
      ...branchProp,
      name: { type: "string" },
      role: { type: "string", enum: [...PERSON_ROLES] },
      aliases: { type: "array", items: { type: "string" }, description: "Other spellings or nicknames, e.g. Hindi spelling" },
      note: { type: ["string", "null"], description: "Short, e.g. 'delivers parts to the customer'" },
      answer_id: { type: "integer" },
      quote: { type: "string", description: "Exact words from the answer that contain the name" },
    }, ["branch", "name", "role", "answer_id", "quote"]),
  },
  {
    name: "get_review_queue",
    description: "Proposals the validator rejected and that still need a human or a corrected proposal.",
    inputSchema: S({ ...branchProp }, ["branch"]),
  },
];

type Json = Record<string, any>;

async function callTool(env: Env, name: string, a: Json): Promise<unknown> {
  const branch = String(a.branch ?? "").toUpperCase();
  if (!BRANCH_RE.test(branch)) throw new Error("branch must be a 3-letter code such as DEL");
  const info = await getBranch(env, branch);
  if (!info) throw new Error(`branch ${branch} is not in the registry (or inactive)`);
  const today = todayIST(env);
  const mem = branchStub(env, branch);

  switch (name) {
    case "get_instructions":
      return { skill_md: SKILL_MD, run_checks_py: RUN_CHECKS_PY,
        note: "Save run_checks_py as scripts/run_checks.py (pip install openpyxl if needed). Follow skill_md for the task you were given." };
    case "get_branch_info":
      return { ...info, voice_token_sha256: undefined, today, stats: await mem.stats(branch, today) };
    case "chat_start":
      return mem.chatStart(branch, Number(a.minutes ?? 60), a.greeting == null ? null : String(a.greeting));
    case "form_wait":
      return mem.formWait(branch, Number(a.after_seq ?? 0), Number(a.after_message_id ?? 0), Number(a.wait_seconds ?? 20));
    case "review_done": {
      const r = await mem.reviewDone(branch, a.note == null ? null : String(a.note));
      // he may have submitted more while this review ran: start the next session for those
      const next = await fireReview(env, branch, "after_review");
      return { ...r, next_review_started: next.fired };
    }
    case "open_week":
      return mem.openWeek(branch, today, String(a.deadline ?? ""));
    case "weekly_preview":
      return mem.weeklyPreview(branch, today, a.sheet ?? null);
    case "save_weekly_report":
      return mem.saveWeekly(branch, today, String(a.note ?? ""), a.sheet ?? null);
    case "chat_wait":
      return mem.chatWait(branch, Number(a.after_id ?? 0), Number(a.wait_seconds ?? 20));
    case "chat_send":
      return mem.chatSend(branch, String(a.text ?? ""), a.ticket_id ? String(a.ticket_id) : null);
    case "chat_end":
      return mem.chatEnd(branch, a.text == null ? null : String(a.text));
    case "get_chat":
      return mem.chatHistory(branch, /^\d{4}-\d{2}-\d{2}$/.test(String(a.date ?? "")) ? String(a.date) : today);
    case "save_workspace":
      return mem.saveWorkspace(branch, {
        ticket_id: String(a.ticket_id ?? ""), status: String(a.status ?? ""),
        question_id: a.question_id == null ? null : Number(a.question_id),
        slots: a.slots && typeof a.slots === "object" ? a.slots : {},
        open_issues: a.open_issues == null ? null : String(a.open_issues), next_move: a.next_move == null ? null : String(a.next_move),
      });
    case "record_chat_answer":
      return mem.recordChatAnswer(branch, Number(a.question_id), Array.isArray(a.message_ids) ? a.message_ids : [], today);
    case "get_playbook":
      return mem.getPlaybook(branch);
    case "save_playbook_note":
      return mem.savePlaybookNote(branch, String(a.category ?? ""), String(a.note ?? ""), a.replaces_id == null ? null : Number(a.replaces_id), today);
    case "get_people": {
      const { results } = await env.CONTROL.prepare("SELECT name FROM engineers WHERE branch_code=? ORDER BY name").bind(branch).all<{ name: string }>();
      return { ...(await mem.getPeople(branch)), known_engineers: results.map((r) => r.name) };
    }
    case "save_person":
      return mem.savePerson(branch, {
        name: String(a.name ?? ""), role: String(a.role ?? ""), aliases: Array.isArray(a.aliases) ? a.aliases.map(String) : [],
        note: a.note == null ? null : String(a.note), answer_id: a.answer_id == null ? null : Number(a.answer_id), quote: a.quote == null ? null : String(a.quote),
      }, false);
    case "sync_tickets":
      if (!Array.isArray(a.tickets)) throw new Error("tickets must be an array");
      return mem.syncTickets(branch, a.mode === "weekly" ? "weekly" : "daily", String(a.source ?? ""), today, a.tickets);
    case "get_memory":
      return mem.getMemory(branch, !!a.include_archived);
    case "get_ticket":
      return mem.getTicket(branch, String(a.ticket_id));
    case "get_pending_answers":
      return {
        today, answers: await mem.pendingAnswers(branch), unanswered_before_today: await mem.unansweredQuestions(branch, today),
        unread_chat: await mem.chatUnread(branch),
      };
    case "propose_update": {
      const { branch: _b, ...rest } = a;
      return mem.proposeUpdate(branch, { branch, ...rest } as any, today);
    }
    case "ask_questions":
      return mem.askQuestions(branch, today, Array.isArray(a.questions) ? a.questions : [],
        a.weekly ? Math.max(150, Number(info.daily_question_cap)) : Number(info.daily_question_cap), Number(info.max_tries));
    case "escalate":
      return mem.escalate(branch, String(a.ticket_id), String(a.reason ?? ""), String(info.escalation_to ?? "management"));
    case "save_report":
      return mem.saveReport(branch, today, String(a.markdown ?? ""));
    case "log_run":
      return mem.logRun(branch, today, String(a.mode ?? ""), String(a.notes ?? ""), a.stats ?? null, a.decisions ?? null);
    case "get_review_queue":
      return mem.reviewQueue(branch);
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  let body: any;
  try { body = await req.json(); } catch { return rpcError(null, -32700, "Parse error"); }
  const batch = Array.isArray(body) ? body : [body];
  const out: unknown[] = [];
  for (const msg of batch) {
    const r = await handleOne(msg, env);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? out : out[0]);
}

async function handleOne(msg: any, env: Env): Promise<unknown | null> {
  const { id, method, params } = msg ?? {};
  if (id === undefined || id === null) return null; // notification
  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: params?.protocolVersion ?? PROTOCOL,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "service-memory", version: "1.0.0" },
            instructions: "Memory and write gate for the service follow-up agent. Always pass the branch code. Facts can only be saved with an exact quote from a confirmed answer.",
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call": {
        try {
          const data = await callTool(env, params?.name, params?.arguments ?? {});
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
        } catch (e: any) {
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${e?.message ?? e}` }], isError: true } };
        }
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (e: any) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e?.message ?? e) } };
  }
}

function rpcError(id: unknown, code: number, message: string) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status: 400 });
}
