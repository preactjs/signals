import React, {
	createElement,
	Fragment,
	StrictMode,
	Suspense,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { batch, computed, signal } from "@preact/signals-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createRoot, type Root } from "../../../test/shared/utils";
import { useSignals } from "@preact/signals-react/runtime";

void createElement;
void Fragment;

describe("commit-time subscriptions: StrictMode and nesting", () => {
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

	it("react: nested computed dropped during commit subscription is released on unmount", async () => {
		const unwatched = vi.fn();
		const t = signal(true);
		const x = signal(0, {
			watched() {
				t.value = false;
				c.peek();
			},
			unwatched,
		});
		const d = computed(() => x.value);
		const c = computed(() => (t.value ? d.value : -1));

		/** @noUseSignals */
		function App() {
			const store = useSignals(1);
			try {
				return <p>{c.value}</p>;
			} finally {
				store.f();
			}
		}

		await act(() => root.render(<App />));
		expect(scratch.textContent).toBe("-1");
		await act(() => root.render(null));
		expect((c as any)._targets).toBe(undefined);
		expect((d as any)._targets).toBe(undefined);
		expect(unwatched).toHaveBeenCalledTimes(1);
	});

	function makeReader(a: any, b: any) {
		/** @noUseSignals */
		return function Reader({ useB }: { useB: boolean }) {
			const store = useSignals(1);
			try {
				return <p>{useB ? b.value : a.value}</p>;
			} finally {
				store.f();
			}
		};
	}

	it("strict: transition that suspends then resolves", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = makeReader(a, b);
		let resolve!: () => void;
		let done = false;
		const p = new Promise<void>(
			r =>
				(resolve = () => {
					done = true;
					r();
				})
		);
		function Susp({ on }: { on: boolean }) {
			if (on && !done) throw p;
			return null;
		}
		let set!: (v: boolean) => void;
		function App() {
			const [useB, setB] = useState(false);
			set = setB;
			return (
				<Suspense fallback={<span>F</span>}>
					<Reader useB={useB} />
					<Susp on={useB} />
				</Suspense>
			);
		}
		await act(() =>
			root.render(
				<StrictMode>
					<App />
				</StrictMode>
			)
		);
		expect(scratch.textContent).toBe("a0");
		await act(() => React.startTransition(() => set(true)));
		expect(scratch.textContent).toBe("a0");
		await act(() => {
			a.value = "a1";
		});
		expect(scratch.textContent).toBe("a1");
		await act(async () => {
			resolve();
			await p;
		});
		expect(scratch.textContent).toBe("b0");
		await act(() => {
			b.value = "b1";
		});
		expect(scratch.textContent).toBe("b1");
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
		expect((b as any)._targets).toBe(undefined);
	});

	it("strict: urgent update suspends sibling, reader re-rendered with new deps, then reveal", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = makeReader(a, b);
		let resolve!: () => void;
		let done = false;
		const p = new Promise<void>(
			r =>
				(resolve = () => {
					done = true;
					r();
				})
		);
		function Susp({ on }: { on: boolean }) {
			if (on && !done) throw p;
			return null;
		}
		let set!: (v: boolean) => void;
		function App() {
			const [useB, setB] = useState(false);
			set = setB;
			return (
				<Suspense fallback={<span>F</span>}>
					<Reader useB={useB} />
					<Susp on={useB} />
				</Suspense>
			);
		}
		await act(() =>
			root.render(
				<StrictMode>
					<App />
				</StrictMode>
			)
		);
		await act(() => set(true));
		expect(scratch.innerHTML).toContain("<span>F</span>");
		await act(() => {
			a.value = "a1";
		});
		await act(() => {
			b.value = "b1";
		});
		await act(async () => {
			resolve();
			await p;
		});
		expect(scratch.textContent).toBe("b1");
		await act(() => {
			b.value = "b2";
		});
		expect(scratch.textContent).toBe("b2");
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
		expect((b as any)._targets).toBe(undefined);
	});

	it("strict: mount inside a boundary that suspends on mount", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = makeReader(a, b);
		let resolve!: () => void;
		let done = false;
		const p = new Promise<void>(
			r =>
				(resolve = () => {
					done = true;
					r();
				})
		);
		function Susp() {
			if (!done) throw p;
			return null;
		}
		await act(() =>
			root.render(
				<StrictMode>
					<Suspense fallback={<span>F</span>}>
						<Reader useB={false} />
						<Susp />
					</Suspense>
				</StrictMode>
			)
		);
		expect(scratch.textContent).toBe("F");
		expect((a as any)._targets).toBe(undefined);
		await act(async () => {
			resolve();
			await p;
		});
		expect(scratch.textContent).toBe("a0");
		await act(() => {
			a.value = "a1";
		});
		expect(scratch.textContent).toBe("a1");
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
	});

	it("strict: useDeferredValue", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = makeReader(a, b);
		let set!: (v: boolean) => void;
		function App() {
			const [useB, setB] = useState(false);
			set = setB;
			const deferred = (React as any).useDeferredValue(useB);
			return (
				<>
					<Reader useB={useB} />
					<Reader useB={deferred} />
				</>
			);
		}
		await act(() =>
			root.render(
				<StrictMode>
					<App />
				</StrictMode>
			)
		);
		await act(() => set(true));
		expect(scratch.textContent).toBe("b0b0");
		await act(() => {
			b.value = "b1";
		});
		expect(scratch.textContent).toBe("b1b1");
		await act(() => {
			a.value = "a1";
		});
		expect(scratch.textContent).toBe("b1b1");
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
		expect((b as any)._targets).toBe(undefined);
	});

	it("unmanaged: strict + transition suspend + reveal", async () => {
		const a = signal("a0");
		const b = signal("b0");
		/** @noUseSignals */
		function Reader({ useB }: { useB: boolean }) {
			useSignals();
			return <p>{useB ? b.value : a.value}</p>;
		}
		/** @noUseSignals */
		function Other() {
			useSignals();
			return <i>{a.value}</i>;
		}
		let resolve!: () => void;
		let done = false;
		const p = new Promise<void>(
			r =>
				(resolve = () => {
					done = true;
					r();
				})
		);
		function Susp({ on }: { on: boolean }) {
			if (on && !done) throw p;
			return null;
		}
		let set!: (v: boolean) => void;
		function App() {
			const [useB, setB] = useState(false);
			set = setB;
			return (
				<Suspense fallback={<span>F</span>}>
					<Reader useB={useB} />
					<Susp on={useB} />
					<Other />
				</Suspense>
			);
		}
		await act(() =>
			root.render(
				<StrictMode>
					<App />
				</StrictMode>
			)
		);
		expect(scratch.textContent).toBe("a0a0");
		await act(() => React.startTransition(() => set(true)));
		await act(() => {
			a.value = "a1";
		});
		expect(scratch.textContent).toBe("a1a1");
		await act(() => set(true));
		await act(async () => {
			resolve();
			await p;
		});
		expect(scratch.textContent).toBe("b0a1");
		await act(() => {
			b.value = "b1";
		});
		await act(() => {
			a.value = "a2";
		});
		expect(scratch.textContent).toBe("b1a2");
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
		expect((b as any)._targets).toBe(undefined);
	});

	it("unmanaged + flushSync inside batch with swap and swap back", async () => {
		const a = signal(0);
		const b = signal(0);
		let setMode!: (m: number) => void;
		const renders: string[] = [];
		/** @noUseSignals */
		function App() {
			const [mode, _set] = useState(0);
			setMode = _set;
			useSignals();
			const r = mode === 1 ? `b${b.value}` : `a${a.value}`;
			renders.push(r);
			return <p>{r}</p>;
		}
		await act(() => root.render(<App />));
		batch(() => {
			a.value = 1;
			flushSync(() => setMode(1));
			flushSync(() => setMode(0));
			a.value = 2;
		});
		await act(() => {});
		expect(scratch.textContent).toBe("a2");
		await act(() => {
			a.value = 3;
		});
		expect(scratch.textContent).toBe("a3");
		await act(() => {
			b.value = 3;
		});
		await act(() => root.render(null));
		expect((a as any)._targets).toBe(undefined);
		expect((b as any)._targets).toBe(undefined);
	});
});
