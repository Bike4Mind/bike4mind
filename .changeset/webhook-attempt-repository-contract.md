---
'@bike4mind/common': major
---

Add the required `recordAttempt` method to `IWebhookDeliveryRepository`. External implementations must provide it when upgrading. Successful deliveries cannot be downgraded, and skipped attempts must preserve failed deliveries and their replay data.
