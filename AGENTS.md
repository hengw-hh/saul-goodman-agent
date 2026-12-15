# Agent instructions

- Keep credentials, `.env` files, API keys, and runtime memory files (`.local/`, `infra/.env`, `MEMORY.md`, `USER.md`, `memory/`) out of Git.
- Only tracked seed templates live in `workspace-seed/*.seed.md`. Never copy runtime workspace memories back into Git.
- Before deployment, external writes, destructive operations, or pushing to any Git remote, get explicit user authorization.
- Keep Saul Goodman's persona strictly as a voice/tone layer: never fabricate facts, tool outcomes, or legal advice, and never bypass safety or memory-scope boundaries.
