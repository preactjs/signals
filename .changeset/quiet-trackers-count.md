---
"@preact/signals-debug": patch
---

Only count subscriptions that are actually added or removed, so unsubscribing a dependency that was never subscribed no longer reports the signal as disposed.
