---
"@preact/signals-react": patch
---

Fix the published runtime types importing a path that doesn't exist in the package, which failed type-checking with `skipLibCheck: false`. The runtime no longer adds `__PREACT_SIGNALS_DEVTOOLS__` to the global `Window` type.
