// Starts a cloud Claude Code session (a claude.ai scheduled task with an API trigger) to review his answers.
// No PC and no open session: the Worker fires it on Submit, after review_done if more answers came in,
// and from the cron every 5 minutes as a safety net (failed start, crashed session, weekly deadline).
import { branchStub } from "./util";

export async function fireReview(env: Env, branch: string, reason: string): Promise<{ fired: boolean; why?: string }> {
  if (!env.ROUTINE_FIRE_URL || !env.ROUTINE_TOKEN) return { fired: false, why: "cloud review not configured" };
  const mem = branchStub(env, branch);
  const c: any = await mem.claimReview(branch, reason);
  if (!c.fire) return { fired: false, why: c.why };
  try {
    const r = await fetch(env.ROUTINE_FIRE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ROUTINE_TOKEN}`, "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01", "content-type": "application/json",
      },
      body: JSON.stringify({ text: `branch=${branch} task=${c.what} answers_waiting=${c.pending} reason=${reason}` }),
    });
    const body = (await r.text()).slice(0, 300);
    let info = `HTTP ${r.status}`;
    try { const j = JSON.parse(body); info += j.claude_code_session_url ? ` ${j.claude_code_session_url}` : ` ${j.error?.message ?? ""}`; } catch { info += ` ${body}`; }
    await mem.noteFire(branch, r.ok, `${c.what}: ${info}`);
    return r.ok ? { fired: true } : { fired: false, why: info };
  } catch (e: any) {
    await mem.noteFire(branch, false, `${c.what}: ${String(e?.message ?? e)}`);
    return { fired: false, why: String(e?.message ?? e) };
  }
}

/** Cron: every active branch gets a chance to start a review (pending answers) or the weekly finalise (deadline passed). */
export async function cronReviews(env: Env): Promise<void> {
  const { results } = await env.CONTROL.prepare("SELECT code FROM branches WHERE active=1").all<{ code: string }>();
  for (const b of results) {
    try { await fireReview(env, b.code, "cron"); } catch { /* next branch */ }
  }
}
