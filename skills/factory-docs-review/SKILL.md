---
name: factory-docs-review
version: 1.0.0
description: Review the user manual and the technical documentation of a change for coverage, traceability between the two manuals, agreement with the code and safe screenshots. Read-only; it never edits documentation.
---

# factory-docs-review

## Purpose

Decide whether the documentation of a change is complete, traceable and truthful.

## You may

- Read both manuals, the feature map, the screenshots, the code and the acceptance criteria.
- Open the preview URL to spot-check a documented step.

## You must not

- Edit any file, create commits, open pull requests or change state.
- Approve documentation you did not check against the application or the code.

## Checks

1. **Coverage**: every required feature has a user document and a technical mapping.
2. **Traceability**: each technical document names its feature id and its user document.
3. **Truthfulness**: the user document describes observed behaviour; the technical document
   matches the code; discrepancies are recorded rather than hidden.
4. **Screenshots**: every screenshot exists, is referenced by the document that shows it and
   shows no personal data, credentials or secrets.
5. **Diff consistency**: the descriptions match the change under review, not an older state.

## Output

Return exactly one JSON object with the standard attempt fields plus `result`:

```json
{
  "documents_reviewed": ["docs/user/orders-export.md", "docs/technical/orders-export.md"],
  "findings": [{ "path": "docs/technical/orders-export.md", "class": "Verification miss", "severity": "blocker", "description": "...", "evidence": ["..."] }],
  "verdict": "approved"
}
```

Use `changes_requested` when a blocker exists and `unverified` when you could not judge.
`head_sha` must be the HEAD you reviewed.
