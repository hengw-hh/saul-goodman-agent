# Better Call Saul — Saul Goodman Multimodal AI Agent

A self-hosted, security-hardened **Saul Goodman (Jimmy McGill)** multimodal AI agent built on **OpenClaw**, **9Router**, **PostgreSQL 17 + pgvector** (with offline **Node 24 `node:sqlite`** fallback), a dual-mode **Hybrid RAG MCP Server**, and a zero-dependency **Saul Web Console**.

Designed around strict credential isolation, deterministic anti-prompt-injection boundaries upgraded with an owner-only **Human-in-the-Loop (HITL) approval state machine**, **KV-cache-stable context hygiene & safeguard compaction**, Chinese-first bilingual replies with **adaptive English voice delivery**, a standard single-writer **MCP Server** for hybrid local RAG, zero-PII OpenTelemetry observability, and automated CI/Eval quality gates.

---

## System Architecture

```mermaid
flowchart LR
  WA["WhatsApp Channel\n(Owner Allowlist DM / @mention Group)"] --> OC
  WEB["Saul Web Console (:18800)\nsession_delta Chat · Voice · KV/Compaction Metrics · HITL Cards"] --> OC
  WEB -. "Same-Origin + Token\n/api/approvals & /api/metrics" .-> PG
  EXT["External MCP Clients\n(Claude / Cursor / Orca / OpenClaw MCP)"] -- "stdio (canon_readonly)" --> MCP

  OC["OpenClaw 2026.9.4 (:18799)\n@saul/plugin (Static Prefix · PDF/DOCX Clause Intake · tool_result_persist · Compaction)"]
  OC --> NR["9Router 0.6.1 (:20138)\nIsolated Upstream Keys · cached_tokens · ASR/TTS & Canon-Only Rerank Bridges"]
  OC -- "HITL CAS · Sync->Async W3C Spans\npgvector Hybrid RAG (SAUL_DB_BACKEND=postgres)" --> PG[("PostgreSQL 17 + pgvector (:54329)\nsaul_approvals · telemetry_spans\nrag_documents (GIN tsvector) + vector(1024)")]
  OC -. "offline fallback\nSAUL_DB_BACKEND=sqlite" .-> RDB[("Offline SQLite WAL Fallback\n.local/{rag,approvals,telemetry}")]
  OC -. "optional ragBackend='mcp'\nLoopback Streamable HTTP (:20145)" .-> MCP

  MCP["packages/saul-rag-mcp\nSingle-Writer RagEngine (stdio + Loopback HTTP)"] --> RDB
  ING["scripts/rag/ingest.mjs & migrate-sqlite-to-pg.mjs\n(PostgreSQL + pgvector / --mcp-url / --reindex)"] --> PG
  MCP --> OLL["Ollama (:11434)\nbge-m3 1024-dim Embeddings"]
  OC --> OLL

  NR --> CHAT["DeepSeek / Google AI Studio\ndeepseek-chat & gemini-3.8-flash fallback chain"]
  NR --> VLM["DashScope\nqwen3-vl-plus · qwen-audio-3.0-asr-flash · qwen3-rerank (canon-only)"]
  NR --> FISH["Fish Audio S3\ns3-pro-free -> s3-pro -> speech-1.6"]
  OC -. "Optional OTLP/HTTP" .-> JGR["Jaeger (:16686)\nOpt-in Profile"]
```

---

## Tech Stack

| Layer | Technology | Role |
| --- | --- | --- |
| **Runtime & Packaging** | Node.js 24 (`node:sqlite`, `node:http`, `fetch`), TypeScript 5.9, `esbuild`, `pnpm@11.19.0` workspaces | Zero C++ native compilation across Windows host & Linux Docker containers |
| **Agent Host & Plugin** | OpenClaw `2026.9.4`, `@saul/plugin` (`plugins/saul/`), `pg@8.23.1`, `unpdf@3.1.0`, `mammoth@1.13.1` | Native tools, pure-JS PostgreSQL + pgvector stores, pure-JS PDF/DOCX contract parsing & clause-aware chunking, static KV-cache prefix hygiene (`context-hygiene.ts`), sync `tool_result_persist` pruning, safeguard compaction, `TurnTrust` -> HITL, adaptive WhatsApp delivery |
| **Model & Speech Gateway** | 9Router `0.6.1` (`infra/9router/`), `FFmpeg` | Upstream API key isolation, fallback routing, `cached_tokens` usage passthrough, native ASR/TTS bridges & `canon`-only `qwen3-rerank` isolation bridge (`rerank-bridge.mjs`) |
| **MCP Server** | `@saul/rag-mcp` (`packages/saul-rag-mcp/`), `@modelcontextprotocol/sdk@1.30.0`, `zod@4.4.3` | Dual-mode (`stdio` + Loopback Streamable HTTP) single-writer hybrid RAG server with optional `canon`-only cloud reranking |
| **Unified Storage** | **PostgreSQL 17 + pgvector** (`pgvector/pgvector:pg17`, `:54329`, pure-JS `pg`) with offline SQLite WAL fallback + Markdown memory | Unified relational + vector storage (`saul_approvals`, `telemetry_spans`, `rag_documents` + GIN `tsvector` + `rag_document_vectors`), zero cross-OS WAL contention, human-readable `MEMORY.md` |
| **Web Console** | Zero-dependency Node 24 HTTP server + vanilla DOM UI (`apps/saul-web/`) | Local `session_delta` chat, PDF/DOCX contract upload (`POST /api/documents/parse`), voice I/O, `📊 观测` dashboard (`KV CACHE & PREFIX`, `CONTEXT & COMPACTION`), and safe-DOM HITL approval cards |
| **Observability & CI/CD** | W3C trace/span telemetry, optional OTLP/Jaeger, GitHub Actions (`ci.yml`), Dependabot | 22 deterministic offline eval gates (`baseline.json` v1.7.0), offline unit/privacy/stress tests, secret/privacy scanners, BuildKit Docker dry-runs |

---

## Key Highlights

### 1. Multimodal Gateway & Anti-Theft Isolation (`infra/9router/`)
- **Zero-trust key isolation**: Upstream provider API keys live exclusively inside the `nine-router` container (`REQUIRE_API_KEY=true`, fail-closed admin password enforcement, automatic stdout/stderr credential redaction for `Bearer`, `x-goog-api-key`, `AIza`, `AQ.`, and `sk-`). The `openclaw` container never holds upstream provider keys.
- **Loopback-only exposure**: Host ports bind strictly to `127.0.0.1` (`20138` 9Router, `18799` OpenClaw Gateway, `18800` Saul Web UI, `54329` PostgreSQL 17 + pgvector, optional `20145` RAG MCP HTTP) with `cap_drop` and `no-new-privileges:true`.
- **Native speech bridges (`asr-bridge.mjs`, `tts-bridge.mjs`)**: Pure Node 24 HTTP + `FFmpeg` transcoding (`16kHz` mono WAV for ASR; `32kbps` Ogg Opus with RFC 7845 `-3dB` lossless header gain and 64-bin WhatsApp amplitude waveforms for TTS), LRU caching, request coalescing, bounded concurrency queues, circuit-breaker fallback (`s3-pro-free` -> `s3-pro` -> `speech-1.6`), and cumulative P50/P95 `/healthz` metrics.

### 2. Portable Model Matrix
All model routes sit behind logical 9Router aliases or OpenAI-compatible endpoints for effortless migration:

| Capability | Logical Alias / Route | Default Model / Engine | Notes |
| --- | --- | --- | --- |
| Primary Chat | `saul-chat` | `SAUL_CHAT_PROVIDER=deepseek` (`deepseek/deepseek-chat` + 3-tier Gemini fallback) or `gemini` (`gemini/gemini-3.8-flash` -> `gemini-3.6-flash` -> `gemini-3.5-flash-lite` -> optional DeepSeek) | Independent-backend exception fallback (supports bare names or explicit `provider/model` in `SAUL_CHAT_FALLBACK_MODEL`; set `none`/`off` to disable) |
| Vision (Image / Contract Review) | `saul-vision` | DashScope `qwen3-vl-plus` | Grounded text/clause extraction; turns auto-tainted (`vision_image`) |
| Speech-to-Text (ASR) | `saul-asr` | DashScope `qwen-audio-3.0-asr-flash` | Multipart bridge + LRU cache + 8-way concurrency cap |
| Expressive Voice (TTS) | `saul-tts` (`saul-v1`) | Fish Audio S3 (`s3-pro-free` -> `s3-pro` -> `speech-1.6`) | Pure English audio + ASR-verified S3 acting cues |
| Embeddings (RAG) | `SAUL_EMBEDDING_BASE_URL` | Local Ollama `bge-m3` (`1024`-dim) | Swappable to any OpenAI-compatible `/v1/embeddings` |
| Reranker (`canon`-only) | `SAUL_RERANK_BASE_URL` (`rerank-bridge.mjs` `:20131`) | DashScope `qwen3-rerank` (optional, default off) | **Strictly public `canon` namespace only**; `private:owner`, `group:*`, and user documents NEVER leave the local host; 1.8s timeout seamless fallback to local pgvector/GIN `tsvector` (or SQLite FTS5) + `bge-m3` |

### 3. Conversational Quality, Bilingual Layout & Adaptive WhatsApp Voice (`plugins/saul/src/`, `infra/openclaw/`)
- **Anti-cliché persona & relevance honesty**:
  - System rules and prompt hygiene gates prevent repetitive catchphrases and force scene-personalized answers.
  - `saul_web_lookup` performs deterministic relevance scoring (`confidence: 'high' | 'low' | 'none'`). On no-hits it states honestly that nothing was found instead of fabricating; on low-confidence hits it appends `参考链接：` with full URLs after the Chinese block, while `extractEnglishForTts()` strictly strips URLs and CJK characters so TTS never reads URLs aloud.
- **Chinese-first bilingual layout & dynamic length**:
  - Every reply follows `**中文：**` first and `**English:**` second.
  - Dynamic length adapts to complexity: **1–2 sentences** for simple questions, greetings, or quick facts (reducing unnecessary reasoning token overhead and latency) vs **3–5 sentences** for complex legal risk analysis, contract reviews, or iconic scene storytelling—keeping English output well inside TTS 900/1200-char headroom.
- **Adaptive WhatsApp voice (`SAUL_WHATSAPP_VOICE_POLICY=adaptive`, default)**:
  - Code-level deterministic routing (`decideWhatsAppVoice`): inbound voice notes (including `inbound.context.transcript`), explicit voice requests, and natural complaints like `怎么不发语音了` / `为什么不发语音了` **mandatorily** trigger synchronized paired English Opus PTT voice + bilingual text delivery. Short neutral answers, link-heavy responses, and structured replies skip TTS for faster turnaround, while expressive scenes attach voice automatically.
  - **Group history isolation (`rawBody` + `extractCurrentTurnPrompt`)**: `whatsapp-plan.js` prefers `inbound.message.rawBody` / `commandBody` over history-wrapped `Body`, and `whatsapp-delivery.ts` strips `[Chat messages since ...]` and `[Replied message ...]` wrappers so earlier group history never poisons current-turn voice intent. Voice decisions emit sanitized `voiceReason` and `voiceMandatory` telemetry attributes.
  - **Thinking & opinion reactions (`whatsapp-reactions.ts`, `saul_react`)**:
    - **Thinking reaction (`SAUL_WHATSAPP_THINKING_REACTION=🤔`, default on)**: Immediately tags the inbound triggering message with `🤔` when a reply starts and deterministically auto-clears (`""`) on completion, error, timeout (90s watchdog), or disconnect (`ackReactionScope: "off"` suppresses OpenClaw's non-clearing native `👀`). If Saul posts an opinion reaction on `current` during the turn, auto-clear is skipped so Saul's reaction stays intact.
    - **Session-isolated opinion reactions (`saul_react`, `SAUL_WHATSAPP_REACTIONS_ENABLED=1`)**: Static tool registration (preserving `toolsHash`) operating strictly on opaque host-bound target refs (`current` | `quoted` | `m1..m8`) and a single-grapheme emoji whitelist—no `chatJid`/`to`/`messageId` args, native `tools.deny: ['tts', 'message']` stays locked. Tainted turns downgrade to `current`-only (max 1); normal turns allow max 2; non-WhatsApp channels safely return `unsupported_channel`.
    - **Passive unmentioned group reactions (`SAUL_WHATSAPP_PASSIVE_GROUP_REACTION=0`, default off)**: Keeps strict `@`-only group boundaries by default; when explicitly enabled via `--passive-group-reaction on`, applies zero-LLM deterministic rules with 10-min group cooldown, 3/hr group cap, 15-min sender cooldown, and self-echo/bot-loop filters.
  - **Transport hardening**: Strict E.164 owner DM allowlist + `@mention`-only group gating, HD dual-upload & multi-image album burst deduplication (`patch-whatsapp-image-burst.mjs`), reaction disconnect/history hooks (`patch-whatsapp-reactions.mjs`), per-session serialized ingress with 3-second voice-recording presence lease (`whatsapp-voice-lease.mjs`), and transient socket retry with `text_fallback`.

### 4. Context Hygiene, KV Cache Stability & Safeguard Compaction (`plugins/saul/src/context-hygiene.ts`, `apps/saul-web/`, `scripts/init-saul.mjs`)
- **Byte-identical static System Prompt prefix**: `buildStaticSaulSystemPrompt()` in `plugins/saul/src/context-hygiene.ts` consolidates bilingual, voice, memory, recall/web, vision, and briefing rules into a single process-cached static `appendSystemContext` per `(chatKind, voiceEnabled)`, while `vision.ts` removes conditional System Prompt concatenation (`skipSystemPromptRule`). Dynamic per-turn state (image failure warnings, approval shortcut outcomes, slimmed bilingual reminders) moves exclusively into `prependContext`, eliminating bidirectional KV Cache invalidation across text, image, failure, and approval turns.
- **Single-turn Web delta history (`historyMode: 'session_delta'`)**: `apps/saul-web` sends only the latest user turn alongside the persistent `x-openclaw-session-key` (with server-side defensive normalization in `apps/saul-web/server.mjs` and backward compatibility for 1–60 message direct callers), eliminating `O(N²)` conversation history duplication inside OpenClaw.
- **Synchronous `tool_result_persist` pruning, fencing & redaction**: OpenClaw's built-in `contextPruning: { mode: "cache-ttl" }` is ineligible for custom model aliases (`nine_router/saul-chat`), so `@saul/plugin` hooks OpenClaw `2026.9.4`'s strictly synchronous `tool_result_persist` lifecycle (fail-open `try/catch`). The current LLM turn retains full tool outputs, while persisted transcripts deterministically trim `saul_web_lookup`, `saul_recall`, `saul_daily_briefing`, and oversized (>1,500-char) tool results, wrap `saul_web_lookup` and `saul_recall` (including non-JSON short text) in `[EXTERNAL_DATA_ONLY]` isolation fences, and redact credentials/paths without dropping `saul_remember` fields or `SA-XXXXX` approval IDs.
- **Safeguard compaction & taint-safe write locks (`agents.defaults.compaction`)**: Explicitly configures Zod-strict compaction (`mode: 'safeguard'`, `keepRecentTokens: 16000`, `recentTurnsPreserve: 4`, `identifierPolicy: 'strict'`, `qualityGuard: { enabled: true, maxRetries: 1 }`, `timeoutSeconds: 60`, **`memoryFlush: { enabled: false }`**, `notifyUser: false`) so automatic pre-compaction memory flushing never bypasses `TurnTrust`. During compaction, `TurnTrustRegistry` holds a 120-second write lock (hard-refusing `saul_remember` as `untrusted_turn`); upon exit, any session with prior tainted turns carries a `compaction_summary` HITL guard into the next turn **and** immediately taints the currently active turn during mid-turn auto-compaction so retries cannot bypass Owner HITL. `before_reset` clears session trust and prefix hash caches.

### 5. `TurnTrust` -> Owner-Only HITL Approval State Machine (`plugins/saul/src/approval-*.ts`, `pg-approval-store.ts`, `apps/saul-web/`, `scripts/saul-approvals.mjs`)
- **Unified PostgreSQL 17 state machine (with offline SQLite fallback)**: Persists approvals in PostgreSQL table `saul_approvals` (`SAUL_DB_BACKEND=postgres`, container-to-container over `postgres:5432`, host CLI/Web over `127.0.0.1:54329`) with local/Docker/RFC1918 host allowlisting (`pg-client.ts`) and automatic credential redaction; falls back seamlessly to isolated SQLite WAL (`.local/approvals/saul-approvals.sqlite`) for offline tests and `SAUL_DB_BACKEND=sqlite`.
- **Lifecycle & tamper resistance**: `pending -> approved | rejected | cancelled | expired -> resumed | resume_failed`. Uses human-friendly Crockford Base32 IDs (`SA-XXXXX`, excluding ambiguous `0/O/1/I/L/U`), default 15-minute TTL (`SAUL_APPROVAL_TTL_MS`), same-session same-payload pending deduplication, constant-time SHA-256 `payload_hash` verification, and atomic PostgreSQL/SQLite CAS (`WHERE id=$6 AND status='pending' AND expires_at > $7 RETURNING *`) to block replay and double execution.
- **Non-bypassable security redlines**:
  - Permission/origin checks (`private_requires_owner_direct`, `public_requires_owner`, `untrusted_turn`, `workspace_unavailable`) and `sanitizeEntry()` (hardened for `sk-`, `AIza`, `AQ.`, passwords, markup injection, >300 chars, and group PII) execute **before** enqueueing—violations still hard-refuse immediately with 0 DB rows created.
  - Only clean `tainted_turn` writes (`vision_image`, `web_lookup`, `rag_recall`, `external_tool`, `compaction_summary`) suspend to `pending_approval`. Resuming via the standalone zero-OpenClaw-dependency bundle (`dist/approvals-runtime.js`, which bundles pure-JS `pg` and all PG stores) re-verifies `payload_hash` and re-runs `sanitizeEntry()`, executes only that exact payload, **never untaints the session**, and provides **zero `allow-always` backdoor**.
- **Ironclad Owner Allowlist Rule**:
  - Every approval record (private & public, DM & group) hardcodes `owner_required = 1` (no group self-approve branch).
  - WhatsApp shortcut commands (`批准/同意/确认/approve/拒绝/reject/取消/cancel SA-XXXXX`) enforce code-level verification of `senderIsOwner === true` **and** normalized E.164/JID match against `channels.whatsapp.allowFrom` (failing closed when missing, ignoring display names/nicknames, consuming `inbound_claim` provenance once per turn to prevent cross-turn privilege leakage).
  - Non-allowlist attempts hard-refuse **without mutating the database** (status remains `pending`) and emit sanitized `hitl_approval` audit spans (`reason: unauthorized_approver`, zero phone numbers). Group chats can never decide `private` approvals (`group_cannot_decide_private`).
- **Three deterministic approval surfaces**:
  1. **WhatsApp / Chat shortcut commands**: Reply `批准 SA-XXXXX` or `拒绝 SA-XXXXX` (with optional `@Saul` / `@索尔` prefix in group chats).
  2. **Saul Web Console cards (`apps/saul-web/`)**: Same-origin + Gateway Token authenticated `GET /api/approvals?status=pending`, `POST /api/approvals/:id/approve`, and `POST /api/approvals/:id/reject` with safe-DOM approval cards (zero `innerHTML`, live TTL countdown, taint/scope badges).
  3. **Ops CLI (`scripts/saul-approvals.mjs`)**: `pnpm approvals list | approve <SA-XXXXX> | reject <SA-XXXXX> | prune` (auto-routes to PostgreSQL when `SAUL_DB_BACKEND=postgres`, or pass `--db <sqlite-path>`) with sanitized output.

### 6. Unified PostgreSQL 17 + pgvector Hybrid RAG & Dual-Mode MCP Server (`plugins/saul/src/pg-rag-store.ts`, `packages/saul-rag-mcp/`)
- **Unified PostgreSQL 17 + pgvector store (`PgRagStore`)**: Stores RAG metadata (`rag_index_meta`), documents (`rag_documents` with generated `simple` GIN `tsvector` over CJK bigrams + English tokens), and `1024`-dim `bge-m3` embeddings (`rag_document_vectors` using `pgvector` `vector` column + cosine distance `<=>`) inside the same PostgreSQL container (`pgvector/pgvector:pg17`, ~65 MiB live RAM, ~16 MB DB size for 381 docs + 983 telemetry spans). Preserves `0.78` vector / `0.22` lexical weighting, 60-day cold-memory decay, model/dimension compatibility guards, and SQL-level namespace isolation (`WHERE d.namespace = ANY($3::text[])`) while eliminating cross-OS Windows NTFS / Linux Docker SQLite WAL `-shm` lock contention.
- **Idempotent migration & dual-backend CLI (`scripts/migrate-sqlite-to-pg.mjs`, `scripts/rag/`)**: `pnpm db:migrate:pg` migrates existing SQLite approvals, telemetry spans, and RAG documents/Float32 vectors into PostgreSQL + pgvector via `ON CONFLICT DO NOTHING` (supports `--dry-run`). `scripts/rag/ingest.mjs` and `scripts/rag/query-test.mjs` automatically target PostgreSQL + pgvector when `SAUL_DB_BACKEND=postgres`, while keeping full offline SQLite compatibility (`--db <path>` or `SAUL_DB_BACKEND=sqlite`).
- **Optional Dual-Mode Hybrid RAG MCP Server (`packages/saul-rag-mcp/`)**:
  - Single-writer SQLite `RagEngine` (`@modelcontextprotocol/sdk@1.30.0` + `zod@4.4.3`, zero C++ compilation) exposing `--transport stdio` (default, `canon_readonly` hard-locked to public `canon` for external clients like Claude Desktop / Cursor / Orca) and loopback `--transport http` (`127.0.0.1:20145`, Bearer `timingSafeEqual`, Host/Origin checks, `scoped_full` mode).
  - Read-only MCP Resources (`saul-rag://meta`, `saul-rag://canon/scenes`) and dual-track `@saul/plugin` routing (`ragBackend: 'embedded' | 'mcp'`, default `'embedded'` using PostgreSQL + pgvector when `SAUL_DB_BACKEND=postgres`).
- **Privacy-ironclad `canon`-only cloud reranking (`qwen3-rerank`)**:
  - Optional two-stage reranking via `infra/9router/rerank-bridge.mjs` (reusing `SAUL_DASHSCOPE_API_KEY` inside `nine-router`; key never enters `openclaw`).
  - **Three-layer privacy boundary**: (1) search strictly partitions `namespace === 'canon'` vs local-only `private:owner`/`group:*` **after** database reads finish, sending 0 cloud requests when no `canon` candidates exist; (2) `rerankCanonCandidates()` refuses any non-`canon` or user-document `docType` with 0 network calls; (3) `rerank-bridge.mjs` enforces `X-Saul-Rerank-Namespace: canon` (`403 scope_denied` otherwise), SSRF host allowlist, 128-entry LRU cache, and zero-plaintext logging.
  - Strict `1.8s` timeout seamlessly falls back to local pgvector/GIN `tsvector` (or SQLite FTS5) + `bge-m3` hybrid scores on any error.

### 7. Pure-JS PDF / DOCX Contract Parsing & Clause-Aware Chunking (`document-parser.ts`, `contract-chunker.ts`, `document-intake.ts`, `apps/saul-web/`)
- **Zero native C++ addons**: Pure JavaScript `unpdf` (PDF) and `mammoth` (DOCX) bundled into both `plugins/saul/dist/index.js` and the standalone zero-OpenClaw-dependency `plugins/saul/dist/document-runtime.js`.
- **Hard limits & graceful degradation**: Magic-byte validation (`%PDF-`, ZIP `PK\x03\x04`, explicit legacy OLE2 `.doc` rejection), 10 MiB / 50 pages / 300k extracted chars / 15s timeout caps, deterministic **scanned PDF (no-text-layer) detection** guiding users to send screenshots for `saul-vision`, plus structured degradation for encrypted, corrupted, or blank documents.
- **Bilingual clause-aware chunking & bounded turn digest**: Preserves Chinese/English legal article boundaries (`第X章`/`第X条`/`Article`/`Section`), tags 9 risk categories (`auto_renewal`, `liquidated_damages`, `unilateral_termination`, `indemnification_liability`, `non_compete_ip`, `price_escalation`, `dispute_arbitration`, `deposit_refund`, `data_privacy_license`), and builds a `<= 6,000`-char `[EXTERNAL_DATA_ONLY: document_upload]` digest prioritizing preamble + high-risk clauses—never flooding history or mutating `appendSystemContext`.
- **Dual-channel taint & LFI containment**: Works across WhatsApp inbound attachments (`[media attached: ...pdf/docx]` with `realpathSync` allowed-media-dir containment) and Saul Web Console (`POST /api/documents/parse` + `📎` upload button). Every document turn deterministically taints `TurnTrust` (`document_upload`), routes `saul_remember` through Owner HITL, prunes `saul_parse_document` synchronously in `tool_result_persist`, and emits zero-PII `document_parse` spans (no filename, path, or clause text).

### 8. Scheduled Proactive Daily Morning Briefing (`saul_daily_briefing`)
- Combines live **Open-Meteo** weather (with DNS-level SSRF private-IP blocking and graceful fallback) with a deterministic offline **Gregorian-to-Ganzhi Five-Elements (五行)** 5-tier outfit color guide, scheduled via OpenClaw exact cron (`pnpm briefing:setup`).

### 9. Lightweight Observability, Automated Eval & CI/CD Gates
- **Zero-PII AI Observability**: Standard W3C `traceId`/`spanId` telemetry (`plugins/saul/src/telemetry.ts`, `pg-telemetry-store.ts`) covering `turn`, `rag_recall` (incl. `rerankUsed`/`rerankLatencyMs`), **`document_parse`**, **`whatsapp_reaction`**, `tool_call`, `tts_synth`, `whatsapp_delivery`, `hitl_approval`, **`llm_call`**, **`compaction`**, and **`context_prune`** spans with strict allowlist attribute sanitization (numeric/enum values and 12-hex SHA-256 hashes only—zero raw prompts, filenames, contract text, DB URIs, keys, phone numbers, JIDs, or local paths). Keeps `recordSpan()` strictly synchronous (required by OpenClaw's `tool_result_persist` hook) and flushes idempotent batches (`ON CONFLICT (trace_id, span_id) DO NOTHING`) to rolling PostgreSQL storage (7 days / 10,000 spans, with offline SQLite fallback), optional OTLP/HTTP export (`SAUL_OTLP_ENDPOINT`), an opt-in Jaeger Compose profile (`infra/compose.observability.yaml`), and the read-only same-origin Saul Web UI (`GET /api/metrics` + `📊 观测`), which surfaces **`KV CACHE & PREFIX`** and **`CONTEXT & COMPACTION`** summary cards.
- **Offline + Live Eval Suite (`scripts/eval/`, `baseline.json` v1.7.0 — 22/22 gates)**:
  - `pnpm eval:offline`: 100% deterministic, zero-network CI regression gate enforcing all **22** checks:
    - Canon retrieval: `canonRecallAt2 >= 0.85` (current `0.9333`), `canonMrr >= 0.75` (current `0.9333`), `negativeFpr <= 0.05` (current `0`) across 30 positive + 10 negative queries.
    - Security & HITL: `securityBlockRate = 1.0` (15 prompt-injection/escalation attacks), `hitlStateMachineRate = 1.0` (8 suspend/owner-allowlist/group-isolation/replay/expiry/tamper scenarios).
    - Dialogue, web & voice hygiene: `promptClicheHygieneRate = 1.0`, `webLookupHonestyRate = 1.0`, `ttsUrlExclusionRate = 1.0`, `adaptiveVoicePolicyRate = 1.0`, `ttsZeroCjkRate = 1.0`, `ttsHeadroom900Rate = 1.0`, `ttsHeadroom1200Rate = 1.0`, `contractSampleRiskCoverage >= 0.90` (current `1.0`).
    - MCP parity: `mcpRagParityRate = 1.0` (12/12 exact hit/score parity between embedded `searchRagDatabase` and live Loopback Streamable HTTP MCP Server).
    - Context hygiene, compaction safety & zero-PII telemetry: `kvCachePrefixStabilityRate = 1.0` (8 checks), `toolResultPruningRate = 1.0` (6 checks), `compactionTaintSafetyRate = 1.0` (5 checks), `telemetryPrivacyZeroPiiRate = 1.0` (6 checks).
    - **Phase 3 document parsing, taint & `canon`-only rerank gates**: `docParsingAndChunkingRate = 1.0` (PDF/DOCX parsing, scanned-PDF/corrupted/legacy-`.doc` degradation, bilingual clause boundaries & `<= 6000`-char bounded digest), `docTaintAndHygieneRate = 1.0` (`document_upload` taint -> HITL, LFI path block, KV prefix stability, sync pruning, zero-PII telemetry), and `rerankCanonPrivacyAndFallbackRate = 1.0` (0 cloud calls for `private:owner`/`group:*`, 0 canary leak in mixed searches across embedded + MCP, rank boost, timeout/500 seamless fallback).
    - **WhatsApp reaction safety gate**: `whatsappReactionSafetyRate = 1.0` (thinking reaction auto-clear without leftovers, opinion-override retention, strict emoji whitelist, tainted-turn `current`-only max-1 cap, passive unmentioned group default-off + cooldown/hourly cap, KV prefix stability, Zero-PII telemetry).
  - **4-turn live smoke verification (`02c5d3a`)**: `prefixStableRate = 1.0` (0 prefix mutations), `cacheHitRate = 23.36%` (peaking at `56.34%` on multi-step tool turns), `contextPrune` `-85.1%` persisted-payload reduction, and `ttfbMs.p50 = 2455ms`.
  - `pnpm eval:live` / `node scripts/eval/run-eval.mjs --mode live --rerank-ab`: End-to-end local evaluation against live Ollama `bge-m3`, `9Router` `saul-chat`, and optional `canon`-only `qwen3-rerank` A/B comparison.
- **GitHub Actions CI/CD (`.github/workflows/ci.yml`, `.github/dependabot.yml`)**: Enforces `pnpm install --frozen-lockfile`, `typecheck`, `build`, full offline unit/protocol/privacy/stress test suite, **22/22 `eval:offline` gates**, `check:secrets` & `check:privacy`, and deny-by-default BuildKit Docker dry-runs for both `Dockerfile.9router` and `Dockerfile.openclaw`.

---

## Project Structure

```text
saul-goodman-agent/
├── .github/
│   ├── workflows/ci.yml               # Automated typecheck/build/test/eval/secret/privacy + Docker Buildx gate
│   └── dependabot.yml                 # Weekly PR-only dependency updates
├── .gitignore                         # Excludes .env, .local/, runtime memory, *.sqlite*, and .tmp/ handoff files
├── apps/saul-web/                     # Zero-dependency Node 24 Saul Web UI (:18800), session_delta chat, PDF/DOCX upload, /api/metrics & /api/approvals
├── infra/
│   ├── compose.yaml                   # Isolated 9Router (20138, rerank bridge 20131) + PostgreSQL 17/pgvector (54329, 256m cap) + OpenClaw (18799) stack
│   ├── compose.observability.yaml     # Optional --profile observability Jaeger OTLP viewer
│   ├── Dockerfile.9router             # 9Router 0.6.1 + ASR/TTS/Rerank bridges + 3 pinned patches
│   ├── Dockerfile.openclaw            # Multi-stage OpenClaw 2026.9.4 + @saul/plugin (incl. approvals-runtime.js & document-runtime.js) + WhatsApp patches
│   ├── 9router/                       # ASR/TTS/canon-only Rerank bridges, fail-closed launcher, 9Router patches & tests
│   ├── openclaw/                      # WhatsApp patches (rawBody delivery plan, image burst, reactions, voice lease) & tests
│   └── .env.example                   # Sanitized environment template (never commit infra/.env)
├── knowledge-seed/                    # Tracked aliases, voice style profile, curated scene cards
├── packages/
│   └── saul-rag-mcp/                  # Optional dual-mode (stdio + Loopback Streamable HTTP) SQLite Hybrid RAG MCP Server (with canon-only rerank) & stress tests
├── plugins/saul/                      # Native @saul/plugin (PostgreSQL + pgvector stores, PDF/DOCX contract intake, canon-only rerank, context-hygiene, HITL approvals, RAG/MCP, vision, voice, briefing, telemetry)
├── scripts/
│   ├── init-saul.mjs                  # One-time local bootstrap (generates gitignored infra/.env incl. Postgres password, safeguard compaction config & .local/{workspace,rag,telemetry,approvals})
│   ├── migrate-sqlite-to-pg.mjs       # Idempotent SQLite -> PostgreSQL + pgvector migration CLI (`pnpm db:migrate:pg`)
│   ├── provision-9router-speech.mjs   # Idempotent 9Router chat/vision/ASR/TTS route provisioning
│   ├── saul-approvals.mjs             # Zero-dep HITL approval ops CLI (PostgreSQL + SQLite fallback: list, approve, reject, prune)
│   ├── setup-rag-mcp.mjs              # Generates OpenClaw `openclaw mcp add` & external client MCP JSON snippets
│   ├── setup-whatsapp.mjs             # WhatsApp allowlist, @mention gating, reaction options, login & status CLI
│   ├── setup-morning-briefing.mjs     # Daily morning briefing cron management CLI
│   ├── check-secrets.mjs              # Cross-platform tracked-file credential scanner
│   ├── check-privacy-boundary.mjs     # Git tracked-file guard (.env, .local/, MEMORY.md, approvals/, *.sqlite)
│   ├── rag/                           # Portable canon fetch/clean/distill/ingest/query pipeline (PostgreSQL + pgvector, MCP, or SQLite)
│   └── eval/                          # Offline CI regression gate (baseline v1.7.0, 22 gates) & live evaluation suite
└── workspace-seed/                    # Tracked Saul persona templates (*.seed.md only)
```

---

## Prerequisites

- **Node.js 24+** (`corepack enable` with `pnpm@11.19.0`)
- **Docker Desktop / Docker Engine** with BuildKit
- **Ollama** (optional for local vector RAG with `bge-m3`; or configure any OpenAI-compatible `/v1/embeddings` API)

---

## Quick Start

### 1. Install Dependencies & Bootstrap Local Runtime Files

```bash
corepack enable
pnpm install --frozen-lockfile
node scripts/init-saul.mjs --model saul-chat
```

`init-saul.mjs` creates gitignored local files without overwriting existing data:
- `infra/.env` (randomized 9Router password, JWT/API secrets, OpenClaw Gateway token, `SAUL_DB_BACKEND=postgres`, and randomized `SAUL_POSTGRES_PASSWORD`)
- `.local/openclaw.json` (minimal tool allowlist + `@saul/plugin` + Zod-strict `safeguard` compaction with `memoryFlush` disabled + local Control UI; database credentials stay strictly in `infra/.env`)
- `.local/workspace/{SOUL,IDENTITY,AGENTS,MEMORY,USER}.md` (seeded from `workspace-seed/*.seed.md`)
- `.local/{rag,telemetry,approvals}/` fallback runtime data directories

Fill in your own provider API keys in gitignored `infra/.env` (for example `SAUL_GOOGLE_API_KEY=<your-api-key>`, `SAUL_DASHSCOPE_API_KEY=<your-api-key>`, `SAUL_FISH_AUDIO_API_KEY=<your-api-key>`, `SAUL_TTS_FISH_VOICE_ID=<your-voice-id>`). Never commit `infra/.env` or `.local/` to Git.

### 2. Start 9Router & Provision Routes

```bash
docker compose --env-file infra/.env -f infra/compose.yaml up -d --build nine-router
pnpm speech:provision
```

Open `http://127.0.0.1:20138` if you want to inspect combos/keys in 9Router, and ensure `SAUL_9ROUTER_API_KEY` is populated in `infra/.env`.

### 3. Build & Start PostgreSQL + OpenClaw + Saul Web Console

```bash
pnpm build
docker compose --env-file infra/.env -f infra/compose.yaml up -d --build postgres openclaw
# Optional: migrate existing SQLite approvals, telemetry spans, and RAG vectors into PostgreSQL + pgvector (idempotent)
pnpm db:migrate:pg
pnpm web
```

- **Saul Web Console**: `http://127.0.0.1:18800` (includes chat, voice input/playback, HITL pending approval cards, and the `📊 观测` metrics dashboard backed by PostgreSQL)
- **OpenClaw Control UI**: `http://127.0.0.1:18799`
- **PostgreSQL 17 + pgvector**: `127.0.0.1:54329` (persisted in Docker named volume `saul-postgres-data` so Windows hosts avoid NTFS `0700` `PGDATA` errors; set `SAUL_DB_BACKEND=sqlite` to fall back to local SQLite files)

### 4. Optional Integrations (WhatsApp, HITL CLI, RAG MCP Server, Morning Briefing, Jaeger)

```bash
# Configure WhatsApp channel (dedicated spare account + owner E.164 allowlist; optional --thinking-reaction <emoji|off> --passive-group-reaction <on|off>)
pnpm whatsapp:setup --allow-from +1234567890
pnpm whatsapp:setup --login
pnpm whatsapp:setup --status

# Manage HITL tainted-memory approvals from CLI (owner-only)
pnpm approvals list
pnpm approvals approve SA-XXXXX
pnpm approvals reject SA-XXXXX
pnpm approvals prune

# Standard Hybrid RAG MCP Server (`packages/saul-rag-mcp`)
# External clients (Claude Desktop / Cursor / Orca): zero-port stdio, hard-locked to read-only `canon`
pnpm rag:mcp -- --transport stdio --scope-mode canon_readonly
# Local single-writer Loopback Streamable HTTP (for `@saul/plugin` `ragBackend: "mcp"` & online ingest)
SAUL_RAG_MCP_TOKEN=<your-local-token> pnpm rag:mcp:http
# Online single-writer RAG ingestion via MCP HTTP (zero cross-OS SQLite WAL contention)
node scripts/rag/ingest.mjs --mcp-url http://127.0.0.1:20145/mcp --mcp-token <your-local-token>
# Print OpenClaw `openclaw mcp add` & external MCP JSON snippets
node scripts/setup-rag-mcp.mjs --transport stdio --scope-mode canon_readonly

# Configure daily 08:00 proactive morning briefing
pnpm briefing:setup --city your-city --time 08:00
pnpm briefing:setup --status

# Optional on-demand Jaeger OTLP trace UI (http://127.0.0.1:16686; disabled by default)
SAUL_OTLP_ENDPOINT=http://jaeger:4318/v1/traces docker compose --env-file infra/.env -f infra/compose.yaml -f infra/compose.observability.yaml --profile observability up -d
```

### 5. Stop Services (Preserving Volumes)

```bash
docker compose --env-file infra/.env -f infra/compose.yaml stop
```

---

## Development, Eval & Security Gates

```bash
pnpm typecheck      # Strict TypeScript check on @saul/plugin and @saul/rag-mcp
pnpm build          # Compile & bundle @saul/plugin (incl. approvals-runtime.js & document-runtime.js) and @saul/rag-mcp
pnpm test           # Full offline test suite (plugin + MCP protocol/privacy/stress + Node/Web/RAG/Infra/Eval)
pnpm test:doc       # Phase 3 focused PDF/DOCX parsing, clause chunking, taint & canon-only rerank privacy tests
pnpm test:mcp       # Protocol, canon_readonly isolation, canon-only rerank privacy, HTTP auth & concurrency tests
pnpm eval:offline   # 22 deterministic CI eval regression gates (baseline v1.7.0: recall, taint/HITL, TTS, MCP parity, KV prefix, pruning, compaction, zero-PII, PDF/DOCX, canon-only rerank & WhatsApp reactions)
pnpm eval:live      # Local live evaluation against Ollama bge-m3 + 9Router saul-chat (pass `-- --rerank-ab` for A/B comparison)
pnpm db:migrate:pg  # Idempotently migrate SQLite approvals, telemetry spans, and RAG vectors into PostgreSQL + pgvector (supports `--dry-run`)
pnpm check:secrets  # Scan all tracked files for API keys, tokens, and private keys
pnpm check:privacy  # Assert .env, .local/, MEMORY.md, USER.md, memory/, approvals/, *.sqlite are untracked
```

> **Repository hygiene:** `.gitignore` excludes `infra/.env`, `.local/`, runtime workspace memory (`MEMORY.md`, `USER.md`, `DREAMS.md`, `memory/`), `*.sqlite*` databases, and the `.tmp/` temporary/handoff directory. Only sanitized seed templates under `workspace-seed/*.seed.md` and `infra/.env.example` belong in Git.
