---
"@preact/signals-core": patch
"@preact/signals": patch
"@preact/signals-react": patch
---

Pause and resume model effects and callback-created `useAsyncComputed` instances across effect cleanup and replay (Preact 11 Suspense, React `<Activity>`, and `<StrictMode>`), keeping paused model `asyncComputed`s pending and resuming `useModel` before paint.
