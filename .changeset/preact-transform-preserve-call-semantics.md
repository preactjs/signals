---
"@preact/signals-preact-transform": patch
---

Preserve signal call semantics when injecting names: skip calls with spread arguments, keep explicit `name` getters or methods in literal options, and use `void 0` for omitted values so a shadowed `undefined` binding cannot become the signal value.
