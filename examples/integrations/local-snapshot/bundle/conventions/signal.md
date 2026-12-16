---
type: Convention
title: Signal
governs: Signal
path: signals/
claim:
  owner_field: assignee
  state_field: progress_status
fields:
  required: [title, superbee_progress_status, change_kind, observed_at]
  optional: [provider, external_id, diff_summary, priority, assignee, expires_at, content_digest, about_doc]
  values:
    superbee_progress_status: [todo, in_progress, done, dismissed]
    priority: [low, normal, urgent]
---
