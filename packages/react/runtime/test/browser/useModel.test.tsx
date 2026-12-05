import { createElement, Fragment, StrictMode, Suspense, version } from "react";
import { signal, effect, createModel } from "@preact/signals-core";
import { useModel, useSignals } from "@preact/signals-react/runtime";
import { renderToString } from "react-dom/server";
import {
	act,
	getConsoleErrorSpy,
	checkConsoleErrorLogs,
	createRoot,
	hydrateRoot,
	type Root,
} from "../../../test/shared/utils.js";
import {
	describe,
	it,
	expect,
	MockInstance,
	vi,
	beforeEach,
	afterEach,
} from "vitest";

describe("useModel", () => {
	let scratch: HTMLDivElement;
	let root: Root;

	async function render(element: JSX.Element): Promise<string> {
		await act(() => {
			root.render(element);
		});
		return scratch.innerHTML;
	}

	beforeEach(async () => {
		scratch = document.createElement("div");
		document.body.appendChild(scratch);
		getConsoleErrorSpy().mockClear();

		root = await createRoot(scratch);
	});

	afterEach(async () => {
		scratch.remove();
		checkConsoleErrorLogs();
	});

	it("creates model instance using model constructor", async () => {
		const CountModel = createModel(() => ({
			count: signal(0),
			increment() {
				this.count.value++;
			},
		}));

		function Counter() {
			const model = useModel(CountModel);
			return <button onClick={() => model.increment()}>{model.count}</button>;
		}

		await render(<Counter />);
		const button = scratch.querySelector("button")!;

		expect(button.textContent).toBe("0");

		await act(() => button.click());

		expect(button.textContent).toBe("1");
	});

	it("creates model instance using wrapper around model constructor", async () => {
		const CountModel = createModel(() => ({
			count: signal(0),
			increment() {
				this.count.value++;
			},
		}));

		function Counter() {
			const model = useModel(() => new CountModel());
			return <button onClick={() => model.increment()}>{model.count}</button>;
		}

		await render(<Counter />);
		const button = scratch.querySelector("button")!;

		expect(button.textContent).toBe("0");

		await act(() => button.click());

		expect(button.textContent).toBe("1");
	});

	it("creates model instance using wrapper around model constructor with arguments", async () => {
		const CountModel = createModel((initialCount: number) => ({
			count: signal(initialCount),
			increment() {
				this.count.value++;
			},
		}));

		function Counter() {
			const model = useModel(() => new CountModel(5));
			return <button onClick={() => model.increment()}>{model.count}</button>;
		}

		await render(<Counter />);
		const button = scratch.querySelector("button")!;

		expect(button.textContent).toBe("5");

		await act(() => button.click());

		expect(button.textContent).toBe("6");
	});

	it("returns the same instance across multiple renders", async () => {
		const CountModel = createModel(() => ({
			count: signal(0),
			increment() {
				this.count.value++;
			},
		}));

		let modelInstances: any[] = [];

		function Counter() {
			const model = useModel(() => new CountModel());
			modelInstances.push(model);
			return (
				<button onClick={() => model.increment()}>{model.count.value}</button>
			);
		}

		await render(<Counter />);
		const button = scratch.querySelector("button")!;

		expect(button.textContent).toBe("0");
		expect(modelInstances.length).toBe(1);

		await act(() => button.click());

		expect(button.textContent).toBe("1");
		expect(modelInstances.length).toBe(2);
		expect(modelInstances[0]).toBe(modelInstances[1]);
	});

	it("diposes the model on unmount", async () => {
		const CountModel = createModel(() => ({ count: signal(0) }));

		let disposeSpy: MockInstance | undefined;
		function Counter() {
			const model = useModel(CountModel);
			disposeSpy = vi.spyOn(model, Symbol.dispose);
			return <div>{model.count}</div>;
		}

		await render(<Counter />);
		expect(disposeSpy).not.toHaveBeenCalled();

		await act(() => root.unmount());
		expect(disposeSpy).toHaveBeenCalledTimes(1);
	});

	it("disposes the model on unmount when created via a factory function", async () => {
		const CountModel = createModel(() => ({ count: signal(0) }));

		let disposeSpy: MockInstance | undefined;
		function Counter() {
			const model = useModel(() => new CountModel());
			disposeSpy = vi.spyOn(model, Symbol.dispose);
			return <div>{model.count}</div>;
		}

		render(<Counter />);
		expect(disposeSpy).not.toHaveBeenCalled();

		await act(() => root.unmount());
		expect(disposeSpy).toHaveBeenCalledTimes(1);
	});

	it("resumes model effects after StrictMode effect replay", async () => {
		const seen: number[] = [];
		const CountModel = createModel(() => {
			const count = signal(0);
			effect(() => {
				seen.push(count.value);
			});
			return { count };
		});

		let model!: InstanceType<typeof CountModel>;
		function Counter() {
			model = useModel(CountModel);
			return <div>{model.count}</div>;
		}

		await render(
			<StrictMode>
				<Counter />
			</StrictMode>
		);

		seen.length = 0;
		await act(() => {
			model.count.value = 1;
		});
		expect(seen).toEqual([1]);

		await act(() => root.unmount());
		model.count.value = 2;
		expect(seen).toEqual([1]);
	});

	it("does not pause or re-run model effects when a sibling suspends", async () => {
		const seen: number[] = [];
		const cleanup = vi.fn();
		const CountModel = createModel(() => {
			const count = signal(0);
			effect(() => {
				seen.push(count.value);
				return cleanup;
			});
			return { count };
		});

		let model!: InstanceType<typeof CountModel>;
		function Counter() {
			model = useModel(CountModel);
			return <div>{model.count}</div>;
		}

		let loaded = false;
		let resolve!: () => void;
		const promise = new Promise<void>(r => {
			resolve = r;
		});
		function Suspender() {
			if (!loaded) throw promise;
			return null;
		}

		function App({ suspend }: { suspend: boolean }) {
			return (
				<Suspense fallback={<span>loading</span>}>
					<Counter />
					{suspend && <Suspender />}
				</Suspense>
			);
		}

		await render(<App suspend={false} />);
		expect(seen).toEqual([0]);
		expect(cleanup).not.toHaveBeenCalled();

		await render(<App suspend={true} />);
		expect(cleanup).not.toHaveBeenCalled();

		await act(async () => {
			loaded = true;
			resolve();
			await promise;
		});
		expect(seen).toEqual([0]);
		expect(cleanup).not.toHaveBeenCalled();

		await act(() => {
			model.count.value = 1;
		});
		expect(seen).toEqual([0, 1]);

		await act(() => root.unmount());
		expect(cleanup).toHaveBeenCalledTimes(2);
	});

	// Before React 18 the useSyncExternalStore shim never reads the server
	// snapshot, so a server render in a browser isn't detected.
	it.skipIf(parseInt(version) < 18)(
		"resumes a server-rendered model once hydration commits",
		async () => {
			const count = signal(0);
			const spy = vi.fn();
			const Model = createModel(() => {
				const value = signal(0);
				effect(() => {
					value.value = count.value;
					spy();
				});
				return { value };
			});

			function App() {
				useSignals();
				const model = useModel(Model);
				return <p>{model.value.value}</p>;
			}

			const container = document.createElement("div");
			document.body.appendChild(container);
			container.innerHTML = renderToString(<App />);
			// Server rendering in a browser warns about useLayoutEffect. Only
			// hydration warnings matter here.
			getConsoleErrorSpy().mockClear();

			// Detected as a server render even though `window` exists.
			count.value = 1;
			count.value = 0;
			expect(spy).toHaveBeenCalledTimes(1);

			let hydrated!: Root;
			await act(() => {
				hydrated = hydrateRoot(container, <App />);
			});
			expect(container.innerHTML).to.equal("<p>0</p>");
			// Hydration creates the model and resumes it on commit, running its
			// effect twice.
			expect(spy).toHaveBeenCalledTimes(3);

			await act(() => {
				count.value = 2;
			});
			expect(container.innerHTML).to.equal("<p>2</p>");

			await act(() => hydrated.unmount());
			spy.mockClear();
			count.value = 3;
			expect(spy).not.toHaveBeenCalled();
			container.remove();
		}
	);

	it("ignores changing the factory function between renders", async () => {
		const CountModel = createModel(() => ({
			count: signal(0),
			increment() {
				this.count.value++;
			},
		}));

		let modelInstances: any[] = [];
		let useAlternateFactory = false;

		function Counter() {
			const factory = useAlternateFactory ? () => new CountModel() : CountModel;
			const model = useModel(factory);
			modelInstances.push(model);
			return (
				<button onClick={() => model.increment()}>{model.count.value}</button>
			);
		}

		render(<Counter />);
		const button = scratch.querySelector("button")!;

		expect(button.textContent).toBe("0");
		expect(modelInstances.length).toBe(1);

		await act(() => {
			useAlternateFactory = true;
			button.click();
		});

		expect(button.textContent).toBe("1");
		expect(modelInstances.length).toBe(2);
		expect(modelInstances[0]).toBe(modelInstances[1]);
	});

	describe("Typescript Types", () => {
		it("fail when using useModel with incompatible model constructor", () => {
			function SimpleClass() {
				// @ts-expect-error Should be a ModelConstructor
				expect(() => useModel(class {})).toThrow();
				return null;
			}

			function SimpleFunction() {
				// @ts-expect-error Factory should return a Model Constructor
				useModel(() => ({}));
				return null;
			}

			const ModelWithArgs = createModel((arg: number) => ({
				value: signal(arg),
			}));

			function WithArgs() {
				// @ts-expect-error useModel cannot instantiate a model constructor with arguments
				useModel(ModelWithArgs);
				// Correct usage is to wrap in a factory function
				useModel(() => new ModelWithArgs(0));
				return null;
			}

			render(
				<>
					<SimpleClass />
					<SimpleFunction />
					<WithArgs />
				</>
			);
		});
	});
});
