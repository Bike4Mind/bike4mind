models.json was captured from a live GET https://api.subq.ai/v1/models with an
Explorer-plan key, unedited. The endpoint returns id/name/object/created/owned_by
only: no context window, capability flag or pricing. It lists the decision models
(subq-snap-*) next to the chat models, and the floating -latest aliases next to
the pinned versions; the source keeps only pinned subq-savant-<version> ids.

The names are not consistent (subq-savant-1.5 is named "subq-savant-1.5"), which
is why the source emits no name.

Recapture with a SubQ key in SUBQ_API_KEY:

  curl -s https://api.subq.ai/v1/models -H "Authorization: Bearer $SUBQ_API_KEY"
