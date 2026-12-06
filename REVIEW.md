# REVIEW.md — doxa-discord-bot review rules

Read by the `opus-reviewer` agent and `/code-review`, always from the BASE branch, so a PR that
edits this file does not change the rules for its own review. An edit to this file is a change to
a control. These rules came from the deleted CI review prompt (2026-12-06); the local review at the
push-review-gate tier is now the only review.

DoxaBot for Discord: Node.js + TypeScript on discord.js. Slash commands (/encourage, /scripture,
/doxaway, /weigh, /promise) backed by the hosted Doxa MCP (`@thedoxaway/mcp-client`), with
Supabase-backed state in `supabase/`.

## Failure modes

- **An interaction left without a reply.** An unhandled error in a command handler
  (`src/commands/*.ts`, `src/index.ts`) that leaves an interaction with no `reply`/`deferReply`
  shows the user "application did not respond".
- **Interaction token expiry.** The first acknowledgement must come within ~3 s and the token lives
  ~15 min. A handler that does slow async work (Doxa MCP, Supabase) before `deferReply()` fails the
  interaction silently.
- **Rate limits.** Repeated Discord API calls that ignore 429 responses, or a command or component
  handler that can be triggered in a tight loop.
- **Component handlers.** Autocomplete, button and component handlers with unhandled rejection
  paths or stale interaction references.
- **Secrets (block).** A hard-coded `DISCORD_BOT_TOKEN`, a client id used as a secret, an API key,
  Supabase URL or key, or any credential-shaped string (JWT, key pattern) in source, tests or
  fixtures instead of env.
- **Supabase without RLS.** A query that assumes row-level security while the client uses the
  service-role key. Service-role credentials must never be reachable from a path a Discord user's
  input can influence. Supabase calls check `error` and handle rejections.
- **TypeScript holes.** `any`, unsafe casts, and missing null guards on optional discord.js fields
  (`interaction.options`, `guild`, `member`, `channel`). External calls have try/catch and a
  user-facing error reply.
- **A test that cannot fail.** New or changed logic without a test change.

## Output

- Every finding names `file:line` and the evidence. Severity: HIGH (must fix), MEDIUM (should fix),
  LOW (nice to have).
- At most 3 style or naming nits. Correctness findings are never capped.
