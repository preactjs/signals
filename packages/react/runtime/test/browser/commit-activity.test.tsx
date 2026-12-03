import React, {
	createElement,
	Fragment,
	StrictMode,
	Suspense,
	useState,
} from "react";
import { signal } from "@preact/signals-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createRoot, type Root } from "../../../test/shared/utils";
import { useSignals } from "@preact/signals-react/runtime";

void createElement;
void Fragment;
const Activity = (React as any).Activity;

function makeReader(a: any, b: any, log?: string[]) {
	/** @noUseSignals */
	function Reader({ useB }: { useB: boolean }) {
		const store = useSignals(1);
		try {
			const v = useB ? b.value : a.value;
			log?.push(v);
			return <p>{v}</p>;
		} finally {
			store.f();
		}
	}
	return Reader;
}

describe.skipIf(!Activity)("commit-time subscriptions: Activity", () => {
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

	for (const strict of [false, true]) {
		const wrap = (el: any) => (strict ? <StrictMode>{el}</StrictMode> : el);
		const name = strict ? " (StrictMode)" : "";

		it(
			"hide then show without props change keeps updating" + name,
			async () => {
				const a = signal("a0");
				const b = signal("b0");
				const Reader = makeReader(a, b);
				let setMode!: (m: string) => void;
				function App() {
					const [mode, _set] = useState("visible");
					setMode = _set;
					return (
						<Activity mode={mode}>
							<Reader useB={false} />
						</Activity>
					);
				}
				await act(() => root.render(wrap(<App />)));
				await act(() => setMode("hidden"));
				await act(() => setMode("visible"));
				expect(scratch.textContent).toBe("a0");
				await act(() => {
					a.value = "a1";
				});
				expect(scratch.textContent).toBe("a1");
				await act(() => root.render(null));
				expect((a as any)._targets).toBe(undefined);
			}
		);

		it("write while hidden is shown on reveal" + name, async () => {
			const a = signal("a0");
			const b = signal("b0");
			const Reader = makeReader(a, b);
			let setMode!: (m: string) => void;
			function App() {
				const [mode, _set] = useState("visible");
				setMode = _set;
				return (
					<Activity mode={mode}>
						<Reader useB={false} />
					</Activity>
				);
			}
			await act(() => root.render(wrap(<App />)));
			await act(() => setMode("hidden"));
			await act(() => {
				a.value = "a1";
			});
			await act(() => setMode("visible"));
			expect(scratch.textContent).toBe("a1");
			await act(() => {
				a.value = "a2";
			});
			expect(scratch.textContent).toBe("a2");
		});

		it("deps change while hidden" + name, async () => {
			const a = signal("a0");
			const b = signal("b0");
			const Reader = makeReader(a, b);
			let setMode!: (m: string) => void;
			let setUseB!: (v: boolean) => void;
			function App() {
				const [mode, _set] = useState("visible");
				const [useB, _setB] = useState(false);
				setMode = _set;
				setUseB = _setB;
				return (
					<Activity mode={mode}>
						<Reader useB={useB} />
					</Activity>
				);
			}
			await act(() => root.render(wrap(<App />)));
			await act(() => setMode("hidden"));
			await act(() => setUseB(true));
			await act(() => setMode("visible"));
			expect(scratch.textContent).toBe("b0");
			await act(() => {
				b.value = "b1";
			});
			expect(scratch.textContent).toBe("b1");
			await act(() => {
				a.value = "a1";
			});
			await act(() => root.render(null));
			expect((a as any)._targets).toBe(undefined);
			expect((b as any)._targets).toBe(undefined);
		});

		it("hidden commit, then discarded render, then reveal" + name, async () => {
			const a = signal("a0");
			const b = signal("b0");
			const Reader = makeReader(a, b);
			const never = new Promise<void>(() => {});
			function T({ on }: { on: boolean }) {
				if (on) throw never;
				return null;
			}
			let setMode!: (m: string) => void;
			let setUseB!: (v: boolean) => void;
			let setT!: (v: boolean) => void;
			function App() {
				const [mode, _set] = useState("visible");
				const [useB, _setB] = useState(false);
				const [t, _setT] = useState(false);
				setMode = _set;
				setUseB = _setB;
				setT = _setT;
				return (
					<>
						<Suspense fallback={<span>Y</span>}>
							<T on={t} />
						</Suspense>
						<Activity mode={mode}>
							<Reader useB={t ? !useB : useB} />
						</Activity>
					</>
				);
			}
			await act(() => root.render(wrap(<App />)));
			await act(() => setMode("hidden"));
			await act(() => setUseB(true)); // hidden commit reading b
			await act(() => React.startTransition(() => setT(true))); // discarded, reads a
			await act(() => setMode("visible"));
			expect(scratch.textContent).toContain("b0");
			await act(() => {
				b.value = "b1";
			});
			expect(scratch.textContent).toContain("b1");
		});
	}

	it("memo'd child: hide then show (no re-render on reveal)", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = React.memo(makeReader(a, b));
		let setMode!: (m: string) => void;
		function App() {
			const [mode, _set] = useState("visible");
			setMode = _set;
			return (
				<Activity mode={mode}>
					<Reader useB={false} />
				</Activity>
			);
		}
		await act(() => root.render(<App />));
		await act(() => {
			a.value = "a1"; // an update render, so the last render has no mount-only effects
		});
		expect(scratch.textContent).toBe("a1");
		await act(() => setMode("hidden"));
		await act(() => setMode("visible"));
		expect(scratch.textContent).toBe("a1");
		await act(() => {
			a.value = "a2";
		});
		expect(scratch.textContent).toBe("a2");
	});

	it("memo'd child: write while hidden (no re-render on reveal)", async () => {
		const a = signal("a0");
		const b = signal("b0");
		const Reader = React.memo(makeReader(a, b));
		let setMode!: (m: string) => void;
		function App() {
			const [mode, _set] = useState("visible");
			setMode = _set;
			return (
				<Activity mode={mode}>
					<Reader useB={false} />
				</Activity>
			);
		}
		await act(() => root.render(<App />));
		await act(() => {
			a.value = "a1";
		});
		await act(() => setMode("hidden"));
		await act(() => {
			a.value = "a2";
		});
		await act(() => setMode("visible"));
		expect(scratch.textContent).toBe("a2");
		await act(() => {
			a.value = "a3";
		});
		expect(scratch.textContent).toBe("a3");
	});
});
