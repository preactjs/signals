# @preact/eslint-plugin-signals

## 0.3.1

### Patch Changes

- [#1011](https://github.com/preactjs/signals/pull/1011) [`9cc089d`](https://github.com/preactjs/signals/commit/9cc089d6294346b6ef812bb8c2cc8c2e34115777) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Don't flag `.value` reads in an awaited expression (e.g. `await fetch(url.value)`) or in the iterable of a `for await` loop in `no-value-after-await`, since they are evaluated before the function suspends.

## 0.3.0

### Minor Changes

- [#940](https://github.com/preactjs/signals/pull/940) [`70c7b9f`](https://github.com/preactjs/signals/commit/70c7b9f3ba4fad54077c3f6da0992160e57ec771) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Add `no-useless-computed` rule that flags `computed()`/`useComputed()` callbacks which only return a single signal's `.value` without transformation

## 0.2.0

### Minor Changes

- [#897](https://github.com/preactjs/signals/pull/897) [`6eeffd3`](https://github.com/preactjs/signals/commit/6eeffd3310ac1bc111f35d67e4cbcd4bd73ee4f9) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Breaking change - change the name to `@preact/eslint-plugin-signals`, you will need to replace the `signals` prefix in the rules to the new name `@preact/signals`.

## 0.1.0

### Minor Changes

- [#880](https://github.com/preactjs/signals/pull/880) [`0e1dc25`](https://github.com/preactjs/signals/commit/0e1dc25e39a2d3141a67e6fef6d7709e63a3cc30) Thanks [@JoviDeCroock](https://github.com/JoviDeCroock)! - Initial release
