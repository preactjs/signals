---
"@preact/signals-core": patch
---

Fix a computed missing updates when a `watched` callback re-evaluates it while it subscribes to its dependencies.
