// @ts-expect-error
// @noUseSignals
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

import React, {
	createElement,
	Suspense,
	StrictMode,
	useLayoutEffect,
	useState,
} from "react";
void createElement;
import {
	batch,
	computed,
	createModel,
	effect,
	signal,
	Signal,
} from "@preact/signals-core";
import { useModel, useSignals } from "@preact/signals-react/runtime";
import {
	Root,
	createRoot,
	act,
	getConsoleErrorSpy,
} from "../../../test/shared/utils";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

describe("commit-time subscriptions", () => {
	let scratch: HTMLDivElement;
	let root: Root;
	let originalSubscribe: typeof Signal.prototype._subscribe;

	beforeEach(async () => {
		scratch = document.createElement("div");
		document.body.appendChild(scratch);
		root = await createRoot(scratch);
		getConsoleErrorSpy().mockClear();
		originalSubscribe = Signal.prototype._subscribe;
	});

	afterEach(async () => {
		await act(() => root.unmount());
		scratch.remove();
		Signal.prototype._subscribe = originalSubscribe;
	});

	// Lost update: a write between render and the replay layout effect.
	it("re-renders when a child layout effect writes a signal the parent read", async () => {
		const s = signal(0);

		function Child() {
			useLayoutEffect(() => {
				s.value = 1;
			}, []);
			return null;
		}

		/** @noUseSignals */
		function Parent() {
			const store = useSignals(1);
			try {
				return (
					<p>
						{s.value}
						<Child />
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<Parent />));
		expect(scratch.textContent).to.equal("1");
	});

	// Other effects created during a managed render are never subscribed.
	it("an effect created during render still reacts to its signals", async () => {
		const s = signal(0);
		const log: number[] = [];

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				useState(() =>
					effect(() => {
						log.push(s.value);
					})
				);
				return <p>x</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		await act(() => {
			s.value = 1;
		});
		expect(log).to.deep.equal([0, 1]);
	});

	// signal.subscribe() in a child layout effect under an unmanaged parent.
	it("signal.subscribe in a child layout effect under unmanaged useSignals fires", async () => {
		const s = signal(0);
		const log: number[] = [];

		function Child() {
			useLayoutEffect(() => s.subscribe(v => log.push(v)), []);
			return null;
		}

		/** @noUseSignals */
		function Parent() {
			useSignals();
			return <Child />;
		}

		await act(() => root.render(<Parent />));
		await act(() => {
			s.value = 1;
		});
		expect(log).to.deep.equal([0, 1]);
	});

	// Managed sibling rendered before an unmanaged sibling: its replay runs
	//    while the unmanaged sibling's patch is still installed.
	it("managed component before an unmanaged sibling still subscribes", async () => {
		const a = signal(0);

		/** @noUseSignals */
		function Managed() {
			const store = useSignals(1);
			try {
				return <p>{a.value}</p>;
			} finally {
				store.f();
			}
		}

		/** @noUseSignals */
		function Unmanaged() {
			useSignals();
			return <span>u</span>;
		}

		await act(() =>
			root.render(
				<div>
					<Managed />
					<Unmanaged />
				</div>
			)
		);
		expect(scratch.textContent).to.equal("0u");
		await act(() => {
			a.value = 1;
		});
		expect(scratch.textContent).to.equal("1u");
	});

	// Managed hook (usage 2) in a child of an unmanaged parent.
	it("managed hook inside a child of an unmanaged parent still subscribes", async () => {
		const s = signal(0);

		/** @noUseSignals */
		function useValue() {
			const store = useSignals(2);
			try {
				return s.value;
			} finally {
				store.f();
			}
		}

		function Child() {
			return <p>{useValue()}</p>;
		}

		/** @noUseSignals */
		function Parent() {
			useSignals();
			return <Child />;
		}

		await act(() => root.render(<Parent />));
		expect(scratch.textContent).to.equal("0");
		await act(() => {
			s.value = 1;
		});
		expect(scratch.textContent).to.equal("1");
	});

	// Computed first read during a render that never commits is left with
	//    TRACKING set but no upstream subscription -> permanently stale.
	it("computed read in a discarded render does not go stale", async () => {
		const s = signal(1);
		const c = computed(() => s.value * 2);
		const d = computed(() => c.value + 1);
		const never = new Promise<void>(() => {});

		/** @noUseSignals */
		function Reader() {
			const store = useSignals(1);
			try {
				return <p>{c.value}</p>;
			} finally {
				store.f();
			}
		}

		function Thrower(): JSX.Element {
			throw never;
		}

		await act(() =>
			root.render(
				<Suspense fallback={<span>loading</span>}>
					<Reader />
					<Thrower />
				</Suspense>
			)
		);
		expect(scratch.textContent).to.equal("loading");

		s.value = 5;
		expect(c.peek()).to.equal(10);
		expect(c.value).to.equal(10);
		expect(d.value).to.equal(11);
	});

	// Same as 6 but the render that read the computed DOES commit: a peek
	//    between render and commit sees a stale computed.
	it("computed read in render is fresh when peeked before commit", async () => {
		const s = signal(1);
		const c = computed(() => s.value * 2);
		let seen: number | undefined;

		function Child() {
			useLayoutEffect(() => {
				s.value = 5;
				seen = c.peek();
			}, []);
			return null;
		}

		/** @noUseSignals */
		function Parent() {
			const store = useSignals(1);
			try {
				return (
					<p>
						{c.value}
						<Child />
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<Parent />));
		expect(seen).to.equal(10);
		expect(scratch.textContent).to.equal("10");
	});

	// Lost update for a dependency newly added by a re-render of an
	//    already-mounted component.
	it("re-render that adds a dependency picks up a write before commit", async () => {
		const a = signal(0);
		const b = signal(0);
		let setShowB!: (v: boolean) => void;

		function Writer({ on }: { on: boolean }) {
			useLayoutEffect(() => {
				if (on) b.value = 7;
			}, [on]);
			return null;
		}

		/** @noUseSignals */
		function App() {
			const [showB, set] = useState(false);
			setShowB = set;
			const store = useSignals(1);
			try {
				return (
					<p>
						{a.value}:{showB ? b.value : "-"}
						<Writer on={showB} />
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(scratch.textContent).to.equal("0:-");
		await act(() => setShowB(true));
		expect(scratch.textContent).to.equal("0:7");
	});

	// A computed that is already subscribed (by this component) and gains a
	//     new dependency while being re-evaluated during a render: the new
	//     upstream subscription is swallowed by the patch and never replayed.
	//     The batch writes `x` too so needsToRecompute(component effect)
	//     short-circuits on `x` and does not refresh `c` before the render.
	it("computed with dynamic deps re-evaluated during render tracks its new dependency", async () => {
		const x = signal(0);
		const flag = signal(false);
		const a = signal(1);
		const b = signal(10);
		const c = computed(() => (flag.value ? b.value : a.value));

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return (
					<p>
						{x.value}:{c.value}
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(scratch.textContent).to.equal("0:1");
		await act(() => {
			batch(() => {
				x.value = 1;
				flag.value = true;
			});
		});
		expect(scratch.textContent).to.equal("1:10");
		await act(() => {
			b.value = 20;
		});
		expect(scratch.textContent).to.equal("1:20");
	});

	// Same root cause; the stale computed is then observed by an unrelated
	//     core effect and by peek().
	it("dynamic computed dependency added during render is visible to peek/effects", async () => {
		const x = signal(0);
		const flag = signal(false);
		const a = signal(1);
		const b = signal(10);
		const c = computed(() => (flag.value ? b.value : a.value));
		const log: number[] = [];

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return (
					<p>
						{x.value}:{c.value}
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		await act(() => {
			batch(() => {
				x.value = 1;
				flag.value = true;
			});
		});
		const dispose = effect(() => {
			log.push(c.value);
		});
		b.value = 20;
		dispose();
		expect(c.peek()).to.equal(20);
		expect(log).to.deep.equal([10, 20]);
	});

	// Same as 10 without batch(): the component reads `count` before `c`,
	//     and `c` itself depends on `count`.
	it("computed that switches deps based on a signal the component also reads", async () => {
		const count = signal(0);
		const low = signal("low");
		const high = signal("high");
		const label = computed(() => (count.value > 5 ? high.value : low.value));

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return (
					<p>
						{count.value}:{label.value}
					</p>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(scratch.textContent).to.equal("0:low");
		await act(() => {
			count.value = 6;
		});
		expect(scratch.textContent).to.equal("6:high");
		await act(() => {
			high.value = "HIGH";
		});
		expect(scratch.textContent).to.equal("6:HIGH");
	});

	// useModel() with an effect inside the model factory, inside a
	//     managed component: the model's effect never re-runs.
	it("useModel factory effects keep reacting", async () => {
		const source = signal(0);
		const log: number[] = [];
		const Model = createModel(() => {
			effect(() => {
				log.push(source.value);
			});
			return {};
		});

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				useModel(Model);
				return <p>m</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		await act(() => {
			source.value = 1;
		});
		expect(log).to.deep.equal([0, 1]);
	});

	// StrictMode sanity: updates + watched/unwatched balance.
	it("StrictMode: updates and watched/unwatched balance", async () => {
		let watched = 0;
		let unwatched = 0;
		const s = signal(0, {
			watched() {
				watched++;
			},
			unwatched() {
				unwatched++;
			},
		});

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return <p>{s.value}</p>;
			} finally {
				store.f();
			}
		}

		await act(() =>
			root.render(
				<StrictMode>
					<App />
				</StrictMode>
			)
		);
		await act(() => {
			s.value = 1;
		});
		expect(scratch.textContent).to.equal("1");
		await act(() => root.render(null));
		expect(watched - unwatched).to.equal(0);
		expect((s as any)._targets).to.equal(undefined);
	});

	it.skipIf(typeof React.startTransition !== "function")(
		"keeps committed dependencies while a transition suspends",
		async () => {
			const source = signal(0);
			const pending = new Promise<void>(() => {});
			const onSuspend = vi.fn();
			let suspend!: () => void;

			function App() {
				const [suspended, setSuspended] = useState(false);
				suspend = () => setSuspended(true);
				const store = useSignals(1);
				try {
					if (suspended) {
						onSuspend();
						throw pending;
					}
					return <p>{source.value}</p>;
				} finally {
					store.f();
				}
			}

			await act(() => {
				root.render(
					<Suspense fallback={<p>Loading</p>}>
						<App />
					</Suspense>
				);
			});
			await act(() => React.startTransition(suspend));
			expect(onSuspend).toHaveBeenCalled();
			expect(scratch.textContent).toBe("0");

			await act(() => {
				source.value = 1;
			});
			expect(scratch.textContent).toBe("1");
		}
	);

	it("preserves debug tracking when an uncommitted dependency is dropped", async () => {
		const { setDebugOptions } = await import("../../../../debug/src/index");
		setDebugOptions({ consoleLogging: false });
		const disposal = vi.spyOn(
			window.__PREACT_SIGNALS_DEVTOOLS__,
			"sendDisposal"
		);
		const source = signal(0);
		const unsubscribe = source.subscribe(() => {});
		const pending = new Promise<void>(() => {});
		let update!: (suspended: boolean) => void;

		function App() {
			const [suspended, setSuspended] = useState(false);
			update = setSuspended;
			const store = useSignals(1);
			try {
				if (suspended) {
					void source.value;
					throw pending;
				}
				return <p>Ready</p>;
			} finally {
				store.f();
			}
		}

		try {
			await act(() => {
				root.render(
					<Suspense fallback={<p>Loading</p>}>
						<App />
					</Suspense>
				);
			});
			await act(() => update(true));
			await act(() => update(false));
			expect(scratch.textContent).toBe("Ready");
			expect(disposal).not.toHaveBeenCalledWith(source, "signal");
		} finally {
			unsubscribe();
			disposal.mockRestore();
			setDebugOptions({ consoleLogging: true });
		}
	});
});
