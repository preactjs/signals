---
"@preact/signals-core": patch
"@preact/signals": patch
"@preact/signals-react": patch
---

Keep an `asyncComputed` pending while its model is paused, so a `suspend` reader keeps waiting instead of rendering without a value. `useModel` now resumes in a layout effect, before paint.
