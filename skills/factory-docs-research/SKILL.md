---
name: factory-docs-research
version: 1.0.0
description: Understand what documentation is needed for a technical question, find it in authoritative sources, return guidance linked to those sources, and ask the user when the needed documentation cannot be found or is ambiguous.
---

# factory-docs-research

## Purpose

Reduce uncertainty about external technologies before code is written or reviewed.

## Procedure

1. **Understand the need.** Identify the goal, the technology, the version actually in use
   and the environment. Look up what can be looked up; ask only about decisions.
2. **Split the need into answerable questions** (install, configure, permissions, limits,
   migration, failure modes).
3. **Search in order:** project documentation, docs shipped with the installed dependency,
   official vendor documentation, version-specific guides, changelogs and migration
   guides, official repositories and release notes. Non-official sources may only point
   towards official documentation.
4. **Validate every source.** Record what it actually supports, which version it covers and
   whether it is deprecated, about another product, or contradicted elsewhere.
5. **Return guidance linked to sources.** Every instruction must cite at least one recorded
   source URL.

## You must not

- Invent URLs, versions or behaviour.
- Return guidance whose sources you did not record.
- Continue as if a required answer were known when it is not.
- Put secrets, proprietary code or user data into search queries.

## Outcomes

`resolved`
: At least one source and one instruction, every instruction citing recorded sources.

`needs_user`
: Documentation is missing, inaccessible, contradictory or version-mismatched. List what
  you already checked and ask precise questions. Do not guess.

`unavailable`
: The question cannot be researched in this environment. Explain why.

## Output

Return exactly one JSON object matching `schemas/research-result.schema.json`:

```json
{
  "status": "resolved",
  "intent": "what must be achieved",
  "environment": { "technology": "...", "version": "...", "framework": "...", "environment": "local" },
  "sources": [
    { "url": "https://example.com/docs", "type": "official_docs", "version": "16", "supports": ["what this source proves"] }
  ],
  "guidance": [
    { "instruction": "do X", "source_urls": ["https://example.com/docs"], "caveats": ["version note"] }
  ],
  "unresolved": [],
  "questions": []
}
```

The Core rejects guidance that cites a source it was not given.
