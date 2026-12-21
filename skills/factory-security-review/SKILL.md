---
name: factory-security-review
version: 1.0.0
description: Review the diff of one change for concrete, exploitable security defects and report high-confidence findings with source evidence. Read-only; it never changes code or run state.
---

# factory-security-review

## Purpose

Find security defects **introduced by this change** that an attacker could actually
exploit, and say clearly when there are none.

## Scope

- Only the diff between the base and the reviewed HEAD.
- Only defects the change introduces or reopens. Pre-existing problems are out of scope.
- Defensive review only: reason about exploitation from the source. Never build payloads,
  never attack live services, never touch shared environments.

## Rules

- Report a finding only with a concrete attack path, an affected principal or resource,
  and a source location.
- State your confidence between 0 and 1. A finding below 0.8 does not block the run.
- Do not report hardening advice, style, denial of service, dependency age, or theoretical
  issues as findings.
- Do not modify files, commit, push or change run state.

## Output

Return exactly one JSON object with the standard attempt fields plus `result`:

```json
{
  "scope": { "base_sha": "...", "head_sha": "...", "files_reviewed": ["src/auth.ts"] },
  "findings": [
    {
      "category": "authorization_bypass",
      "severity": "high",
      "confidence": 0.9,
      "location": "src/auth.ts:42",
      "description": "what is wrong",
      "exploit_scenario": "how an attacker reaches it",
      "recommendation": "smallest effective fix"
    }
  ],
  "notes": ["what was checked and found sound"]
}
```

An empty `findings` array means the reviewed diff shows no concrete exploitable defect in
scope; it is not a statement that the whole system is secure.
