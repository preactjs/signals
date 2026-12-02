---
"@preact/eslint-plugin-signals": patch
---

Don't flag `.value` reads in an awaited expression (e.g. `await fetch(url.value)`) or in the iterable of a `for await` loop in `no-value-after-await`, since they are evaluated before the function suspends.
