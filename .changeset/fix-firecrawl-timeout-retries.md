---
"@bike4mind/services-core": patch
---

report Firecrawl scrape timeouts as timeouts, retry only transient scrape failures (timeouts, 429, 5xx) and cap each scrape at 60s. A self-hosted Firecrawl server must serve the `/v2` endpoints.
