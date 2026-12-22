# Nahboard — Repo Agent Guidelines

## Git & Deployment Workflow

- **Verify before committing:** Run `pnpm test`, `pnpm run test:node`, and `pnpm run check` (with Node 22.23+ / 24+) before pushing or deploying.
- **Secrets hygiene:** Never commit `.dev.vars`, `.env`, `.p8` keys, database files (`data/`), or API tokens. Inject Worker secrets via `cf deploy --secrets-file .dev.vars` or environment variables.

## Project Layout

- **Runtime-agnostic API & Web UI (Hono + SQLite FTS5):** `src/app.ts`, `src/features/`, `src/lib/` (`db.ts`, `storage.ts`, `notifiers.ts`, `apns.ts`, `auth.ts`, `fts.ts`, `guardrails.ts`), `migrations/`.
- **Cloudflare Workers + D1 entrypoint:** `src/index.ts`, `cloudflare.config.ts`.
- **Standalone Node 22/24 + SQLite + Docker server:** `server/node.mjs`, `server/sqlite.mjs`, `server/local-blobs.mjs`, `Dockerfile`, `docker-compose.yml`.
- **CLI & Agent Skill:** `cli/nahboard.mjs` (plus `cli/board.mjs` alias), `skills/nahboard/SKILL.md`.
- **Tests:** `test/nahboard.test.ts` (Cloudflare Workers/D1 Vitest suite) and `test/node-runtime.test.mjs` (Node SQLite + local blobs + notifiers + CLI integration tests).
- **Optional native mobile/desktop clients:** `app/` (Expo React Native iOS/Web) and `desktop/` (Tauri v2 macOS).
