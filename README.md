# Better Call Saul — Saul Goodman Multimodal AI Agent

A self-hosted, security-hardened **Saul Goodman (Jimmy McGill)** multimodal AI agent built on **OpenClaw**, **9Router**, **Node 24 (`node:sqlite`)**, and a zero-dependency **Saul Web Console**.

Designed around strict credential isolation, deterministic anti-prompt-injection boundaries, bilingual English-primary expressive voice delivery, hybrid local RAG, lightweight OpenTelemetry observability, and automated CI/Eval quality gates.

---

## Key Highlights

### 1. Multimodal Gateway & Anti-Theft Isolation (`infra/9router/`)
- **Zero-trust key isolation**: Upstream provider API keys live exclusively inside the `nine-router` container (`REQUIRE_API_KEY=true`, fail-closed admin password enforcement, automatic stdout/stderr credential redaction for `Bearer`, `x-goog-api-key`, `AIza`, `AQ.`, and `sk-`). The `openclaw` container never holds upstream provider keys.
- **Loopback-only exposure**: Host ports bind strictly to `127.0.0.1` (`20138` 9Router, `18799` OpenClaw Gateway, `18800` Saul Web UI) with `cap_drop` and `no-new-privileges:true`.
- **Native speech bridges (`asr-bridge.mjs`, `tts-bridge.mjs`)**: Zero external JS audio libraries—pure Node 24 HTTP + `FFmpeg` transcoding (`16kHz` mono WAV for ASR; `32kbps` Ogg Opus with RFC 7845 `-3dB` lossless header gain and 64-bin WhatsApp amplitude waveforms for TTS), LRU caching, request coalescing, bounded concurrency queues, circuit-breaker fallback (`s3-pro-free` -> `s3-pro` -> `speech-1.6`), and cumulative P50/P95 `/healthz` metrics.

### 2. Portable Model Matrix
All model routes are isolated behind logical 9Router aliases or OpenAI-compatible endpoints for effortless migration:

| Capability | Logical Alias / Route | Default Model / Engine | Notes |
| --- | --- | --- | --- |
| Primary Chat | `saul-chat` | Google AI Studio `gemini-3.8-flash` (exception fallback `gemini-3.6-flash` -> `gemini-3.5-flash-lite`) | Fast bilingual persona dialogue |
| Vision (Image / Contract Review) | `saul-vision` | DashScope `qwen3-vl-plus` | Grounded text/clause extraction; turns auto-tainted |
| Speech-to-Text (ASR) | `saul-asr` | DashScope `qwen-audio-3.0-asr-flash` | Multipart bridge + LRU cache + 8-way concurrency cap |
| Expressive Voice (TTS) | `saul-tts` (`saul-v1`) | Fish Audio S3 (`s3-pro-free` -> `s3-pro` -> `speech-1.6`) | Pure English audio + ASR-verified S3 acting cues |
| Embeddings (RAG) | `SAUL_EMBEDDING_BASE_URL` | Local Ollama `bge-m3` (`1024`-dim) | Swappable to any OpenAI-compatible `/v1/embeddings` |

### 3. WhatsApp Channel Engineering (`infra/openclaw/`, `plugins/saul/src/whatsapp-delivery.ts`)
- **Strict access & group gating**: E.164 owner DM allowlist and strict `@mention`-only group replies.
- **Image burst & HD dual-upload deduplication**: Collapses WhatsApp's paired standard+HD uploads into the highest-resolution frame and batches multi-image album bursts cleanly (`patch-whatsapp-image-burst.mjs`).
- **Voice lease state machine & ingress queue**: Per-session serialized ingress with a 3-second voice-recording presence lease and automatic timeout cleanup (`whatsapp-voice-lease.mjs`, `patch-whatsapp-voice-lifecycle.mjs`).
- **Synchronized paired delivery**: Completes English Opus PTT synthesis + 64-bin waveform generation before sending, then dispatches voice note and vivid bilingual text back-to-back with transient socket retry and automatic `text_fallback`.
- **Clean expressive audio**: Downstream Fish Audio S3 acting cues are verified against ASR to prevent spoken tag leaks, while visible chat text stays 100% free of bracketed tags or Markdown artifacts.

### 4. Hybrid Local RAG & `TurnTrust` Security Guard (`plugins/saul/src/`)
- **Zero-dependency hybrid search**: Built on Node 24's `node:sqlite` combining `FTS5` BM25 + L2-normalized `Float32Array` vector cosine similarity, strict similarity thresholds, 60-day cold-memory half-life decay, and ironclad namespace isolation (`canon`, `private:owner`, `group:<sha256>`).
- **Deterministic anti-prompt-injection (`TurnTrustRegistry`)**: Any turn that ingests an image/screenshot (`vision.ts`), executes a controlled SSRF-guarded web lookup (`saul_web_lookup`), or runs external/recall tools is automatically tainted—blocking `saul_remember` from persisting untrusted third-party instructions into `MEMORY.md` or group session files. `sanitizeEntry` additionally rejects secrets, HTML/markup, and public PII.

### 5. Scheduled Proactive Daily Morning Briefing (`saul_daily_briefing`)
- Combines live **Open-Meteo** weather (with DNS-level SSRF private-IP blocking and graceful fallback) with a deterministic offline **Gregorian-to-Ganzhi Five-Elements (五行)** 5-tier outfit color guide, scheduled via OpenClaw exact cron (`pnpm briefing:setup`).

### 6. Lightweight Observability, Automated Eval & CI/CD Gate
- **Lightweight AI Observability (`< 15 MB` overhead, zero PII)**: Standard W3C `traceId`/`spanId` telemetry (`plugins/saul/src/telemetry.ts`) with strict allowlist attribute sanitization (never stores prompts, dialogue, phone numbers, or keys), non-blocking rolling SQLite storage (7 days / 10,000 spans), optional OTLP/HTTP export (`SAUL_OTLP_ENDPOINT`), read-only same-origin Web UI dashboard (`GET /api/metrics` + `📊 观测`), and an opt-in Jaeger Compose profile (`infra/compose.observability.yaml`, disabled by default).
- **Offline + Live Eval Suite (`scripts/eval/`)**:
  - `pnpm eval:offline`: 100% deterministic CI gate evaluating 30 canon + 10 negative queries (`Recall@2`, `MRR`, `FPR <= 5%`), 15 prompt-injection/escalation attacks (`100%` block rate), and 10 synthetic contract clauses (bilingual + TTS 900/1200 headroom & zero-CJK guard) against `baseline.json`.
  - `pnpm eval:live`: End-to-end local evaluation against live Ollama `bge-m3` and `9Router` `saul-chat`.
- **GitHub Actions CI/CD (`.github/workflows/ci.yml`, `.github/dependabot.yml`)**: Enforces `pnpm install --frozen-lockfile`, `typecheck`, `build`, `109+` offline unit tests, `eval:offline`, `check:secrets`, `check:privacy` (`git ls-files` boundary check), and deny-by-default BuildKit Docker dry-runs for both `Dockerfile.9router` and `Dockerfile.openclaw`.

---

## Project Structure

```text
saul-goodman-agent/
├── .github/
│   ├── workflows/ci.yml             # Automated lint/test/eval/secret/privacy + Docker Buildx gate
│   └── dependabot.yml               # Weekly PR-only dependency updates
├── apps/saul-web/                   # Zero-dependency Node 24 Saul Web UI (:18800) + /api/metrics
├── infra/
│   ├── compose.yaml                 # Isolated 9Router (20138) + OpenClaw (18799) stack
│   ├── compose.observability.yaml   # Optional --profile observability Jaeger OTLP viewer
│   ├── Dockerfile.9router           # 9Router 0.6.1 + ASR/TTS bridges + 3 pinned patches
│   ├── Dockerfile.openclaw          # Multi-stage OpenClaw 2026.9.4 + @saul/plugin + WhatsApp patches
│   ├── 9router/                     # ASR/TTS bridges, fail-closed launcher, 9Router patches & tests
│   ├── openclaw/                    # WhatsApp patches, voice lease state machine & tests
│   └── .env.example                 # Sanitized environment template (never commit infra/.env)
├── knowledge-seed/                  # Tracked aliases, voice style profile, curated scene cards
├── plugins/saul/                    # Native @saul/plugin (memory, RAG, vision, voice, briefing, telemetry)
├── scripts/
│   ├── init-saul.mjs                # One-time local bootstrap (generates gitignored infra/.env & .local/)
│   ├── provision-9router-speech.mjs # Idempotent 9Router chat/vision/ASR/TTS route provisioning
│   ├── setup-whatsapp.mjs           # WhatsApp allowlist, @mention gating, login & status CLI
│   ├── setup-morning-briefing.mjs   # Daily morning briefing cron management CLI
│   ├── check-secrets.mjs            # Cross-platform tracked-file credential scanner
│   ├── check-privacy-boundary.mjs   # Git tracked-file guard (.env, .local/, MEMORY.md, *.sqlite)
│   ├── rag/                         # Portable canon fetch/clean/distill/ingest/query pipeline
│   └── eval/                        # Offline CI regression gate & live evaluation suite
└── workspace-seed/                  # Tracked Saul persona templates (*.seed.md only)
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
- `infra/.env` (randomized 9Router password, JWT/API secrets, and OpenClaw Gateway token)
- `.local/openclaw.json` (minimal tool allowlist + `@saul/plugin` + local Control UI)
- `.local/workspace/{SOUL,IDENTITY,AGENTS,MEMORY,USER}.md` (seeded from `workspace-seed/*.seed.md`)

Fill in your own provider API keys in gitignored `infra/.env` (for example `SAUL_GOOGLE_API_KEY=<your-api-key>`, `SAUL_DASHSCOPE_API_KEY=<your-api-key>`, `SAUL_FISH_AUDIO_API_KEY=<your-api-key>`, `SAUL_TTS_FISH_VOICE_ID=<your-voice-id>`). Never commit `infra/.env` or `.local/` to Git.

### 2. Start 9Router & Provision Routes

```bash
docker compose --env-file infra/.env -f infra/compose.yaml up -d --build nine-router
pnpm speech:provision
```

Open `http://127.0.0.1:20138` if you want to inspect combos/keys in 9Router, and ensure `SAUL_9ROUTER_API_KEY` is populated in `infra/.env`.

### 3. Build & Start OpenClaw + Saul Web Console

```bash
docker compose --env-file infra/.env -f infra/compose.yaml up -d --build openclaw
pnpm web
```

- **Saul Web Console**: `http://127.0.0.1:18800` (includes chat, voice input/playback, and the `📊 观测` metrics dashboard)
- **OpenClaw Control UI**: `http://127.0.0.1:18799`

### 4. Optional Integrations (WhatsApp, Morning Briefing, Jaeger Tracing)

```bash
# Configure WhatsApp channel (dedicated spare account + owner E.164 allowlist)
pnpm whatsapp:setup --allow-from +1234567890
pnpm whatsapp:setup --login
pnpm whatsapp:setup --status

# Configure daily 08:00 proactive morning briefing
pnpm briefing:setup --city your-city --time 08:00
pnpm briefing:setup --status

# Optional on-demand Jaeger OTLP trace UI (http://127.0.0.1:16686; disabled by default)
SAUL_OTLP_ENDPOINT=http://jaeger:4318/v1/traces docker compose --env-file infra/.env -f infra/compose.yaml -f infra/compose.observability.yaml --profile observability up -d

# Optional Standard MCP Server for Hybrid RAG (`packages/saul-rag-mcp`)
# External clients (Claude Desktop / Cursor / Orca): zero-port stdio, locked to read-only public `canon`
pnpm rag:mcp -- --transport stdio --scope-mode canon_readonly
# Local single-writer Loopback Streamable HTTP (for @saul/plugin `ragBackend: "mcp"` & online `ingest.mjs --mcp-url`)
SAUL_RAG_MCP_TOKEN=<your-local-token> pnpm rag:mcp:http
# Print OpenClaw `openclaw mcp add` & external MCP JSON snippets
node scripts/setup-rag-mcp.mjs --transport stdio --scope-mode canon_readonly
```

### 5. Stop Services (Preserving Volumes)

```bash
docker compose --env-file infra/.env -f infra/compose.yaml stop
```

---

## Development, Eval & Security Gates

```bash
pnpm typecheck      # Strict TypeScript check on @saul/plugin
pnpm build          # Compile & bundle @saul/plugin
pnpm test           # Full offline unit test suite (109+ tests)
pnpm eval:offline   # Deterministic CI eval regression gate (recall, taint security, TTS headroom)
pnpm eval:live      # Local live evaluation against Ollama bge-m3 + 9Router saul-chat
pnpm check:secrets  # Scan tracked files for API keys, tokens, and private keys
pnpm check:privacy  # Assert .env, .local/, MEMORY.md, USER.md, memory/, *.sqlite are untracked
```
