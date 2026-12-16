# Private feedback notes

Internal note bodies are readable through the JWT-only feedback history endpoint with `users:moderate`. General audit entries contain report/note IDs, author, time and action metadata. Reporter responses do not include notes.

A note expires at its report text's existing deadline. If that text row is absent, the original report creation plus the existing 90-day retention is the conservative fallback. Reads hide expired bodies immediately; MongoDB's TTL index removes the rows asynchronously. Adding a note after the deadline is refused. Adding a note never renews report retention. Reports without a verifiable existing reporter account cannot acquire new note bodies.

Report deletion removes its notes in the same transaction. Self-serve account purge removes owner-associated notes, and hard account deletion removes them in the user-delete transaction. Note creation locks both the reporter and report, so concurrent purge/deletion cannot leave a new orphan.

Status changes remain idempotent: changing a closed report's resolution requires reopening and closing it again, preserving the existing transition/Undo audit contract.
