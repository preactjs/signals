---
"@preact/signals-react": major
---

Only subscribe to signals once React commits a component.

Signals read during render are now recorded without subscribing to them. Once React commits the render, a layout effect subscribes to exactly the signals that render read. A render that React discards, e.g. one that suspends during mount, a StrictMode double render, or an interrupted transition, no longer leaks subscriptions or leaves `watched`/`unwatched` unbalanced. A mounted component also keeps its subscriptions while an update is pending or suspended, and a signal written between render and commit still re-renders the component.

Breaking: a signal's `watched` callback now runs when the component commits instead of during its first render. A component that suspends on mount waiting for data loaded by a `watched` callback will now stay suspended. A `watched` callback that sets the signal's value re-renders the component, so the first render sees the previous value.
