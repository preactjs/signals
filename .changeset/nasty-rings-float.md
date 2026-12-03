---
"@preact/signals-react": major
---

Only subscribe to signals once React commits a component. Signals read during render are recorded without subscribing, and the subscriptions are swapped in from a layout effect after commit. Renders that React discards (e.g. suspending during mount or an interrupted transition) no longer leak subscriptions or leave `watched` callbacks unbalanced, and signal writes between render and commit still re-render the component.
