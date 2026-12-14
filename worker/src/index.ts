// Routes
//   POST /mcp/<MCP_SECRET>                  MCP server for the Claude morning agent (custom connector)
//   GET  /v/<BRANCH>/<token>                coordinator answer table (one link per branch); /chat = old chat page
//   GET  /v/<BRANCH>/<token>/api/form       table rows + review state; POST submits all filled rows at once
//   GET  /v/<BRANCH>/<token>/api/questions  open questions
//   POST /v/<BRANCH>/<token>/api/transcribe audio -> text (Workers AI Whisper)
//   POST /v/<BRANCH>/<token>/api/answer     save a confirmed answer, bound to its question
//   GET  /v/<BRANCH>/<token>/api/chat?after=N   live chat messages + whether the agent is online
//   POST /v/<BRANCH>/<token>/api/chat       coordinator sends a chat message (typed or voice)
//   GET  /admin/<ADMIN_SECRET>[/<BRANCH>]   reports, review queue, people, playbook, new voice link
//   GET  /m/<MGMT_SECRET>[/<BRANCH>/<id>]   management: weekly reports + trend + history (all branches), read-only

import { handleMcp } from "./mcp";
import { voicePage, formPage, adminHome, adminBranch, managementPage, managementWeekPage } from "./pages";
import { getBranch, branchStub, todayIST, sha256, safeEqual, randomToken } from "./util";
import { BRANCH_RE } from "./validator";
import { fireReview, cronReviews } from "./review";
import { nextCloseIST } from "./weekly";

export { BranchMemory } from "./branch-do";

const WHISPER_PROMPT =
  "Service report for industrial machines. Words: ticket, CRM, control box, motor, PCB, display, " +
  "part pending, quotation, spares, installation, engineer, customer, servo, solenoid, sensor.";

export default {
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(cronReviews(env));
  },

  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (parts[0] === "mcp") {
        if (!safeEqual(parts[1] ?? "", env.MCP_SECRET ?? "")) return new Response("Not found", { status: 404 });
        return handleMcp(req, env);
      }
      if (parts[0] === "v") return voice(req, env, parts, ctx);
      if (parts[0] === "admin") {
        if (!safeEqual(parts[1] ?? "", env.ADMIN_SECRET ?? "")) return new Response("Not found", { status: 404 });
        return admin(req, env, parts);
      }
      if (parts[0] === "m") {
        if (!safeEqual(parts[1] ?? "", env.MGMT_SECRET ?? "")) return new Response("Not found", { status: 404 });
        const base = `/m/${parts[1]}`;
        const { results } = await env.CONTROL.prepare("SELECT code,name FROM branches WHERE active=1 ORDER BY code").all<{ code: string; name: string }>();
        if (parts.length === 2) {
          const list = await Promise.all(results.map(async (b) => ({ ...b,
            weekly: (await branchStub(env, b.code).weeklyHistory(b.code, 26)) as any[],
            daily: (await branchStub(env, b.code).sentReports(b.code)) as any[] })));
          return html(managementPage(list, base));
        }
        // /m/<secret>/<BRANCH>/<weekly id>: one past week as it was sent
        const b = results.find((x) => x.code === String(parts[2] ?? "").toUpperCase());
        if (parts.length === 4 && b) {
          const weeks = (await branchStub(env, b.code).weeklyHistory(b.code, 200)) as any[];
          const i = weeks.findIndex((w) => w.id === Number(parts[3]));
          if (i >= 0) return html(managementWeekPage(b, weeks[i], weeks[i + 1] ?? null, base));
        }
        return new Response("Not found", { status: 404 });
      }
      if (url.pathname === "/") return new Response("Service follow-up agent is running.", { headers: { "content-type": "text/plain" } });
      return new Response("Not found", { status: 404 });
    } catch (e: any) {
      return Response.json({ ok: false, error: String(e?.message ?? e) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

const html = (s: string) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });

async function voice(req: Request, env: Env, p: string[], ctx: ExecutionContext): Promise<Response> {
  const code = (p[1] ?? "").toUpperCase();
  const token = p[2] ?? "";
  if (!BRANCH_RE.test(code)) return new Response("Not found", { status: 404 });
  const info = await getBranch(env, code);
  if (!info || !info.voice_token_sha256 || !safeEqual(await sha256(token), info.voice_token_sha256))
    return new Response("This link is not valid. Ask the office for a new one.", { status: 404 });
  const mem = branchStub(env, code);

  if (p.length === 3 && req.method === "GET")
    return new Response(formPage(code, info.name), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
  if (p.length === 4 && p[3] === "chat" && req.method === "GET")
    return new Response(voicePage(code, info.name, info.coordinator ?? ""), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });

  if (p[3] !== "api") return new Response("Not found", { status: 404 });
  const action = p[4];

  if (action === "questions" && req.method === "GET") return Response.json(await mem.openQuestions(code));

  if (action === "form" && req.method === "GET") {
    const v: any = await mem.formView(code, todayIST(env));
    const rtt = Number(new URL(req.url).searchParams.get("rtt") ?? 0);
    if (rtt) await mem.chatPoll(code, 1e12, rtt); // page speed sample only
    v.messages = (await mem.chatHistory(code, todayIST(env))).messages;
    return Response.json(v);
  }
  if (action === "form" && req.method === "POST") {
    const b: any = await req.json();
    const r = await mem.formSubmit(code, Array.isArray(b.items) ? b.items : [], todayIST(env));
    // no session is waiting in cloud mode: start one now (the page shows 'starting' at once)
    if (r.ok) ctx.waitUntil(fireReview(env, code, "submit"));
    return Response.json(r, { status: r.ok ? 200 : 400 });
  }

  if (action === "chat" && req.method === "GET")
    return Response.json(await mem.chatPoll(code, Number(new URL(req.url).searchParams.get("after") ?? 0) || 0,
      Number(new URL(req.url).searchParams.get("rtt") ?? 0) || undefined));
  if (action === "chat" && req.method === "POST") {
    const b: any = await req.json();
    const r = await mem.coordinatorSay(code, String(b.text ?? ""), b.raw_transcript ? String(b.raw_transcript).slice(0, 4000) : null, String(b.via ?? "typed"));
    return Response.json(r, { status: r.ok ? 200 : 400 });
  }

  if (action === "transcribe" && req.method === "POST") {
    const buf = await req.arrayBuffer();
    if (buf.byteLength < 500) return Response.json({ error: "recording too short" }, { status: 400 });
    if (buf.byteLength > 3_000_000) return Response.json({ error: "recording too long" }, { status: 413 });
    const out: any = await env.AI.run(env.WHISPER_MODEL as any, {
      audio: toBase64(buf), task: "transcribe", initial_prompt: WHISPER_PROMPT, vad_filter: true,
    } as any);
    const text = String(out?.text ?? "").trim();
    return Response.json(text ? { text } : { error: "no speech found" });
  }

  if (action === "answer" && req.method === "POST") {
    const b: any = await req.json();
    const kind = b.kind === "ask_engineer" ? "ask_engineer" : "answer";
    const r = await mem.submitAnswer(code, Number(b.question_id), b.raw_transcript ?? null, String(b.final_text ?? ""), kind, todayIST(env));
    return Response.json(r, { status: r.ok ? 200 : 400 });
  }
  return new Response("Not found", { status: 404 });
}

async function admin(req: Request, env: Env, p: string[]): Promise<Response> {
  const secret = p[1];
  if (p.length === 2) {
    const { results } = await env.CONTROL.prepare("SELECT code,name FROM branches WHERE active=1 ORDER BY code").all<{ code: string; name: string }>();
    const list = await Promise.all(results.map(async (b) => ({ ...b, stats: await branchStub(env, b.code).stats(b.code) })));
    return html(adminHome(secret, list));
  }
  const code = p[2].toUpperCase();
  const info = await getBranch(env, code);
  if (!info) return new Response("Unknown branch", { status: 404 });
  const mem = branchStub(env, code);
  let link: string | undefined;

  if (req.method === "POST") {
    if (p[3] === "approve") await mem.approveReport(code, Number(p[4]));
    else if (p[3] === "resolve") await mem.resolveReview(code, Number(p[4]));
    else if (p[3] === "purge") {
      // wipes the branch memory; the form must repeat the branch code
      const f = await req.formData();
      if (String(f.get("confirm") ?? "").toUpperCase() !== code) return new Response("Type the branch code to confirm.", { status: 400 });
      await mem.purgeAll(code);
    }
    else if (p[3] === "rebuild-week") {
      // recomputes the last weekly report's tables from current memory; note and date stay
      const r: any = await mem.rebuildWeekly(code);
      if (!r.ok) return new Response(`Not rebuilt: ${r.error}`, { status: 400 });
    }
    else if (p[3] === "reopen-week") {
      // takes back the last weekly report and reopens its unanswered rows until the coming Tuesday 19:00 IST
      const f = await req.formData();
      if (String(f.get("confirm") ?? "").toUpperCase() !== code) return new Response("Type the branch code to confirm.", { status: 400 });
      const r: any = await mem.reopenWeek(code, nextCloseIST(Date.now()));
      if (!r.ok) return new Response(`Not reopened: ${r.error}`, { status: 400 });
    }
    else if (p[3] === "unescalate") await mem.unescalate(code, decodeURIComponent(p[4] ?? ""));
    else if (p[3] === "delete-note") await mem.deletePlaybookNote(code, Number(p[4]));
    else if (p[3] === "delete-person") await mem.deletePerson(code, Number(p[4]));
    else if (p[3] === "add-person") {
      const f = await req.formData();
      const aliases = String(f.get("aliases") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const r = await mem.savePerson(code, { name: String(f.get("name") ?? ""), role: String(f.get("role") ?? ""), aliases, note: String(f.get("note") ?? "") || null }, true);
      if (!r.saved) return new Response(`Not saved: ${(r as any).errors?.join("; ")}`, { status: 400 });
    } else if (p[3] === "new-voice-link") {
      const token = randomToken();
      await env.CONTROL.prepare("UPDATE branches SET voice_token_sha256=? WHERE code=?").bind(await sha256(token), code).run();
      link = `${new URL(req.url).origin}/v/${code}/${token}`;
    }
    if (!link) return Response.redirect(`${new URL(req.url).origin}/admin/${secret}/${code}`, 303);
  }
  return html(adminBranch(secret, code, info.name, await mem.listReports(code), await mem.reviewQueue(code), link,
    (await mem.getPlaybook(code)).notes, (await mem.getPeople(code)).people, await mem.workspaces(code), await mem.pageSpeed(code), await mem.escalatedTickets(code), await mem.reviewStatus(code)));
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
