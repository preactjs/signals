// @ts-expect-error
// @noUseSignals
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

import React, { createElement, Fragment, Suspense, useState } from "react";
void createElement;
void Fragment;
import { computed, signal, Signal } from "@preact/signals-core";
import { useSignals } from "@preact/signals-react/runtime";
import {
	Root,
	createRoot,
	act,
	getConsoleErrorSpy,
} from "../../../test/shared/utils";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

describe("commit-time subscriptions: watched and reveal", () => {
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

	// React re-runs layout effects when a Suspense boundary reveals its content,
	// without rendering. That must not commit a render React discarded.
	it.skipIf(typeof React.startTransition !== "function")(
		"Suspense reveal must not commit dependencies of a discarded transition render",
		async () => {
			const a = signal("a0");
			const b = signal("b0");
			const never = new Promise<void>(() => {});

			let resolveHide!: () => void;
			let hideResolved = false;
			const hidePromise = new Promise<void>(r => {
				resolveHide = () => {
					hideResolved = true;
					r();
				};
			});

			/** @noUseSignals */
			function C({ useB }: { useB: boolean }) {
				const store = useSignals(1);
				try {
					return <p>{useB ? b.value : a.value}</p>;
				} finally {
					store.f();
				}
			}

			// Suspends forever in the transition, inside a boundary that is
			// currently showing content, so the transition is never committed.
			function T({ useB }: { useB: boolean }) {
				if (useB) throw never;
				return null;
			}

			let hide!: () => void;
			function S() {
				const [hidden, setHidden] = useState(false);
				hide = () => setHidden(true);
				if (hidden && !hideResolved) throw hidePromise;
				return null;
			}

			let setUseB!: (v: boolean) => void;
			function Parent() {
				const [useB, _setUseB] = useState(false);
				setUseB = _setUseB;
				return (
					<>
						<Suspense fallback={<span>Y</span>}>
							<T useB={useB} />
						</Suspense>
						<Suspense fallback={<span>X</span>}>
							<C useB={useB} />
							<S />
						</Suspense>
					</>
				);
			}

			await act(() => root.render(<Parent />));
			expect(scratch.textContent).to.equal("a0");

			// 1. Discarded transition: C renders reading `b`, T suspends forever.
			await act(() => React.startTransition(() => setUseB(true)));
			expect(scratch.textContent).to.equal("a0");

			// 2. Urgent update hides C behind a fallback without re-rendering it.
			await act(() => hide());
			// C stays in the DOM, hidden with display: none
			expect(scratch.innerHTML).to.contain("<span>X</span>");

			// 3. Reveal: C's layout effects re-run, `_commit` runs.
			await act(async () => {
				resolveHide();
				await hidePromise;
			});
			expect(scratch.textContent).to.equal("a0");

			// C still displays `a`, so it must re-render when `a` changes.
			await act(() => {
				a.value = "a1";
			});
			expect(scratch.textContent).to.equal("a1");
		}
	);

	// Breaking change: a render that never commits no longer subscribes, so it
	// doesn't run `watched` either. Don't suspend on mount waiting for data a
	// `watched` callback loads.
	it("does not run watched for a render that suspends on mount", async () => {
		let resolveReady!: () => void;
		const ready = new Promise<void>(r => (resolveReady = r));
		let watchedCount = 0;
		const data = signal<string | undefined>(undefined, {
			watched() {
				// Lazy load on first subscriber.
				watchedCount++;
				setTimeout(() => {
					data.value = "loaded";
					resolveReady();
				}, 0);
			},
		});

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				const v = data.value;
				if (v === undefined) throw ready;
				return <p>{v}</p>;
			} finally {
				store.f();
			}
		}

		await act(() =>
			root.render(
				<Suspense fallback={<p>Loading</p>}>
					<App />
				</Suspense>
			)
		);
		await act(async () => {
			await new Promise(r => setTimeout(r, 50));
		});
		expect(watchedCount).toBe(0);
		expect(scratch.textContent).toBe("Loading");
	});

	// Breaking change: `watched` runs when the component commits instead of
	// during its first render, which then re-renders with what it set.
	it("runs watched on commit and re-renders with the values it set", async () => {
		const ext = { v: "fresh" };
		const s = signal("stale", {
			watched() {
				this.value = ext.v;
			},
		});
		const seen: string[] = [];
		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				seen.push(s.value);
				return <p>{s.value}</p>;
			} finally {
				store.f();
			}
		}
		await act(() => root.render(<App />));
		expect(scratch.textContent).toBe("fresh");
		expect(seen).toEqual(["stale", "fresh"]);
	});

	it("debug: does not report a never-subscribed computed as disposed", async () => {
		const { setDebugOptions } = await import("../../../../debug/src/index");
		setDebugOptions({ consoleLogging: false });
		const disposal = vi.spyOn(
			window.__PREACT_SIGNALS_DEVTOOLS__,
			"sendDisposal"
		);
		const source = signal(1);
		const c = computed(() => source.value * 2);
		const pending = new Promise<void>(() => {});
		let update!: (suspended: boolean) => void;

		/** @noUseSignals */
		function App() {
			const [suspended, setSuspended] = useState(false);
			update = setSuspended;
			const store = useSignals(1);
			try {
				if (suspended) {
					void c.value;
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
			expect(disposal).not.toHaveBeenCalledWith(c, "computed");
		} finally {
			disposal.mockRestore();
			setDebugOptions({ consoleLogging: true });
		}
	});
});
