---
'@bike4mind/services-core': major
---

Custom lake ownership transfer, ownership offer, and departed-member cleanup adapters must now supply `db.grantOffers` with `findPendingFor` and `resolve`.
