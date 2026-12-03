---
"@preact/signals": patch
"@preact/signals-react": patch
---

Keep a callback-created `useAsyncComputed` tracking its dependencies after its effects are cleaned up and replayed (Preact 11 Suspense, React `<Activity>`).
