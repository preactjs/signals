---
"@preact/signals": patch
---

Keep `useModel` and owned `useAsyncComputed` instances alive when their component is parked by a Suspense boundary that suspends again. Preact 11.0.1+ keeps memoized hook state across the suspension, so disposing in the effect cleanup left the component using a disposed instance.
