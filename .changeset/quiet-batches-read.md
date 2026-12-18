---
"@preact/signals-core": patch
---

Don't re-run an effect after a batch that puts its signals back to their previous values when a computed the effect depends on was read inside that batch.
