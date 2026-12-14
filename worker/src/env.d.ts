declare module "*.md" { const text: string; export default text; }
declare module "*.py" { const text: string; export default text; }

interface Env {
  BRANCH: DurableObjectNamespace<import("./branch-do").BranchMemory>;
  CONTROL: D1Database;
  AI: Ai;
  MCP_SECRET: string;
  ADMIN_SECRET: string;
  MGMT_SECRET: string;
  /** optional: claude.ai scheduled task "API trigger" URL + its token, to start a cloud review session on Submit */
  ROUTINE_FIRE_URL?: string;
  ROUTINE_TOKEN?: string;
  WHISPER_MODEL: string;
  TIMEZONE_OFFSET_MINUTES: string;
}
