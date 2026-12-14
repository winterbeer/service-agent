export interface BranchInfo {
  code: string; name: string; coordinator: string | null; escalation_to: string | null;
  daily_sheet_url: string | null; voice_token_sha256: string | null;
  daily_question_cap: number; max_tries: number; active: number;
}

export async function getBranch(env: Env, code: string): Promise<BranchInfo | null> {
  return (await env.CONTROL.prepare("SELECT * FROM branches WHERE code=? AND active=1").bind(code).first<BranchInfo>()) ?? null;
}

export function branchStub(env: Env, code: string) {
  return env.BRANCH.get(env.BRANCH.idFromName(code));
}

export function todayIST(env: Env): string {
  const off = Number(env.TIMEZONE_OFFSET_MINUTES ?? "330");
  return new Date(Date.now() + off * 60000).toISOString().slice(0, 10);
}

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export function randomToken(bytes = 24): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
