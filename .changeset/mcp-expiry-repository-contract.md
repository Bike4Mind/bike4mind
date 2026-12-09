---
# prettier-ignore
"@bike4mind/common": major
---

Add required MCP key expiry methods to `IUserApiKeyRepository`. External repository adapters must implement `findExpiringExplicitScopeOnly`, `claimExpiryReminder`, `releaseExpiryReminder`, and `findExpiredExplicitScopeOnlyByKeyPrefix` before upgrading.
