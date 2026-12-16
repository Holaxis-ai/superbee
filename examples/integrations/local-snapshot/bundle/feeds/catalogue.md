---
type: Reference
title: Catalogue
resource: urn:example:catalogue
target_kind: Item
identity:
  id: "{key}"
fields:
  title: name
  availability: status
owned_fields: [title, availability]
auto_apply: [new, changed]
needs_review: [disappeared]
completeness: partial
---
