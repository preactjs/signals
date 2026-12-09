---
"@preact/signals": patch
"@preact/signals-react": patch
---

Run `useModel` factories untracked so signals read during model initialization do not subscribe the rendering component.
