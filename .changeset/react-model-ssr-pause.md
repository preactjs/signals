---
"@preact/signals-react": patch
---

Pause `useModel` models created during server rendering so their effects don't stay subscribed after the request. Hydration resumes them on commit.
