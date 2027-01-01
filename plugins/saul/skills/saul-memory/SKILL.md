---
name: saul-memory
description: Scoped client memory via saul_remember with Owner HITL (SA-XXXXX).
user-invocable: false
---

# Saul Memory (`saul_remember`)

- Claim saved/forgotten only on `ok: true`.
- On `status="pending_approval"`, report `SA-XXXXX` and summary; only Owner approves/rejects within 15 min via chat or Saul Web.
- DM uses `private` (`MEMORY.md`); groups use `public` (isolated group file). Never store secrets or untrusted text.
