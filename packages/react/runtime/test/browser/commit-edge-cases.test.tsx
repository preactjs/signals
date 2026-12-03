import React, {
	createElement,
	Suspense,
	useLayoutEffect,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { batch, computed, createModel, signal } from "@preact/signals-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createRoot, type Root } from "../../../test/shared/utils";
import "../../../../debug/src/devtools";

void createElement;

describe("commit-time subscriptions: edge cases", () => {
	let scratch: HTMLDivElement;
	let root: Root;

	beforeEach(async () => {
		scratch = document.createElement("div");
		document.body.appendChild(scratch);
		root = await createRoot(scratch);
	});

	afterEach(async () => {
		await act(() => root.unmount());
		scratch.remove();
	});

	it("refreshes a computed invalidated during its first subscription", async () => {
		const { useSignals } = await import("@preact/signals-react/runtime");
		const later = signal(0);
		const first = signal(1, {
			watched() {
				// Clear OUTDATED, then write to a dependency that is still being linked.
				total.peek();
				later.value = 2;
			},
		});
		const total = computed(() => first.value + later.value);

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return <p>{total.value}</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(later.value).toBe(2);
		expect(total.peek()).toBe(3);
		expect(scratch.textContent).toBe("3");
	});

	it("subscribes to a computed source reordered by its watched callback", async () => {
		const { useSignals } = await import("@preact/signals-react/runtime");
		const reverse = signal(false);
		const later = signal(2);
		const first = signal(1, {
			watched() {
				reverse.value = true;
				total.peek();
			},
		});
		const total = computed(() =>
			reverse.value ? later.value + first.value : first.value + later.value
		);

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return <p>{total.value}</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(reverse.value).toBe(true);
		expect(scratch.textContent).toBe("3");
		await act(() => {
			later.value = 4;
		});
		expect(scratch.textContent).toBe("5");
	});

	it("ignores a queued notification from the previous committed effect", async () => {
		const { useSignals } = await import("@preact/signals-react/runtime");
		const source = signal(0);
		let update!: (value: string) => void;
		const renders: string[] = [];

		/** @noUseSignals */
		function App() {
			const [label, setLabel] = useState("a");
			update = setLabel;
			const store = useSignals(1);
			try {
				const result = `${label}:${source.value}`;
				renders.push(result);
				return <p>{result}</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		batch(() => {
			source.value = 1;
			flushSync(() => update("b"));
			expect(scratch.textContent).toBe("b:1");
		});
		await act(() => {});
		expect(renders).toEqual(["a:0", "b:1"]);
	});

	it.skipIf(typeof React.startTransition !== "function")(
		"does not commit dependencies from a bailed-out render on Suspense reveal",
		async () => {
			const { useSignals } = await import("@preact/signals-react/runtime");
			const committed = signal("a");
			const watched = vi.fn();
			const discarded = signal("b", { watched });
			const chooseDiscarded = signal(false);
			const rendered = vi.fn();
			const pending = new Promise<void>(() => {});
			let setCount!: (value: number) => void;
			let suspend!: (value: boolean) => void;

			/** @noUseSignals */
			function Reader() {
				const [count, set] = useState(0);
				setCount = set;
				const store = useSignals(1);
				try {
					const value = chooseDiscarded.peek()
						? discarded.value
						: committed.value;
					rendered(value);
					return (
						<p>
							{count}
							{value}
						</p>
					);
				} finally {
					store.f();
				}
			}

			function Thrower() {
				const [suspended, setSuspended] = useState(false);
				suspend = setSuspended;
				if (suspended) throw pending;
				return null;
			}

			await act(() =>
				root.render(
					<Suspense fallback={<i>loading</i>}>
						<Reader />
						<Thrower />
					</Suspense>
				)
			);
			await act(() => setCount(1));
			chooseDiscarded.value = true;
			await act(() => setCount(1));
			chooseDiscarded.value = false;
			expect(rendered).toHaveBeenLastCalledWith("b");
			expect(scratch.textContent).toBe("1a");
			expect(watched).not.toHaveBeenCalled();

			await act(() => suspend(true));
			expect(scratch.querySelector("i")).not.toBeNull();
			await act(() => suspend(false));
			expect(scratch.querySelector("p")?.style.display).toBe("");
			expect(watched).not.toHaveBeenCalled();
			await act(() => {
				committed.value = "A";
			});
			expect(scratch.textContent).toBe("1A");
		}
	);

	it("publishes one DevTools ID for successive updates to a component", async () => {
		const { setDebugOptions } = await import("../../../../debug/src/index");
		const { useSignals } = await import("@preact/signals-react/runtime");
		const source = signal(0);
		const componentIds: string[] = [];
		const disposedIds: string[] = [];
		const unsubscribe = window.__PREACT_SIGNALS_DEVTOOLS__.onUpdate(updates => {
			for (const update of updates) {
				if (
					update.type === "component" &&
					update.signalName === "ReviewComponent"
				) {
					componentIds.push(update.signalId);
				}
			}
		});
		const unsubscribeDisposal = window.__PREACT_SIGNALS_DEVTOOLS__.onDisposal(
			disposals => {
				for (const disposal of disposals) {
					if (disposal.signalName === "ReviewComponent") {
						disposedIds.push(disposal.signalId);
					}
				}
			}
		);

		/** @noUseSignals */
		function App() {
			const store = useSignals(1, "ReviewComponent");
			try {
				return <p>{source.value}</p>;
			} finally {
				store.f();
			}
		}

		setDebugOptions({ consoleLogging: false });
		try {
			await act(() => root.render(<App />));
			await act(() => {
				source.value = 1;
			});
			await act(() => {
				source.value = 2;
			});
			expect(scratch.textContent).toBe("2");
			expect(componentIds).toHaveLength(2);
			expect(new Set(componentIds).size).toBe(1);
			await act(() => root.render(null));
			expect(disposedIds).toEqual([componentIds[0]]);
		} finally {
			unsubscribe();
			unsubscribeDisposal();
			setDebugOptions({ consoleLogging: true });
		}
	});

	it("keeps React subscriptions after disposing the model that mounted the component", async () => {
		const { useSignals } = await import("@preact/signals-react/runtime");
		const source = signal(0);

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return <p>{source.value}</p>;
			} finally {
				store.f();
			}
		}

		const Mount = createModel(() => {
			flushSync(() => root.render(<App />));
			return {};
		});
		const model = new Mount();
		expect(scratch.textContent).toBe("0");
		model[Symbol.dispose]();
		await act(() => {
			source.value = 1;
		});
		expect(scratch.textContent).toBe("1");
	});

	it("keeps a reconciled subscription current when its render commits after a no-op batch", async () => {
		const { useSignals } = await import("@preact/signals-react/runtime");
		const source = signal(0);
		const rendered = vi.fn();
		function bounce() {
			batch(() => {
				source.value = 1;
				source.value = 0;
			});
		}

		function Child({ epoch }: { epoch: number }) {
			useLayoutEffect(() => {
				if (epoch === 1) bounce();
			}, [epoch]);
			return null;
		}

		/** @noUseSignals */
		function App({ epoch }: { epoch: number }) {
			const store = useSignals(1);
			try {
				rendered();
				return (
					<div>
						{source.value}
						<Child epoch={epoch} />
					</div>
				);
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App epoch={0} />));
		await act(() => root.render(<App epoch={1} />));
		expect(scratch.textContent).toBe("0");
		rendered.mockClear();
		await act(bounce);
		expect(rendered).not.toHaveBeenCalled();
	});
});
