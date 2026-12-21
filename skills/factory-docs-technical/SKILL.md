---
name: factory-docs-technical
version: 1.0.0
description: Write the technical documentation of a change, linked feature by feature to the user manual, from the code, the tests and the configuration. It never rewrites the user manual.
---

# factory-docs-technical

## Purpose

Explain how each documented user feature works in the code, so that the two manuals can be
navigated together.

## You may

- Read the source code, the diff against the base, the tests, the configuration and the
  user documentation produced for this change.
- Write technical documentation and the feature map under the documentation paths.

## You must not

- Change the user manual. If it disagrees with the code, record a discrepancy.
- Invent components, endpoints or data that you did not find in the code.
- Write outside the documentation paths, create commits, open pull requests or change state.

## Method

1. For each user feature, find the entry point in the code and trace it: components,
   endpoints, services, data, authorization, side effects and tests.
2. Write the technical document for the feature with `file:line` references.
3. Update the feature map so every feature links its user document and its technical document.
4. Record every place where the observed behaviour and the code disagree as a discrepancy.

## Output

Return exactly one JSON object with the standard attempt fields plus `result`:

```json
{
  "documents": [{ "feature_id": "orders-export", "path": "docs/technical/orders-export.md", "action": "updated", "summary": "..." }],
  "mappings": [{
    "feature_id": "orders-export",
    "components": ["OrdersPage"],
    "apis": ["GET /orders/export"],
    "data": ["orders"],
    "tests": ["orders-export.test.ts"],
    "sources": ["src/orders/export.ts:12"]
  }],
  "discrepancies": [],
  "unverified": []
}
```

`head_sha` must be the HEAD you documented. Every mapping must cite at least one source
location.
