import {
	createModel,
	effect,
	signal,
	useAsyncComputed,
	useModel,
} from "@preact/signals";
import { createElement, render } from "preact";
import type { ComponentChildren, FunctionComponent } from "preact";
// @ts-ignore The untyped shim avoids preact/compat's global React declaration.
import { Suspense as CompatSuspense } from "./suspense-compat.js";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const Suspense = CompatSuspense as FunctionComponent<{
	fallback?: ComponentChildren;
	children?: ComponentChildren;
}>;

function defer() {
	let resolve!: () => void;
	const promise = new Promise<void>(res => {
		resolve = res;
	});
	return { promise, resolve };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// Preact 11.0.1+ keeps the hook state of a mounted component that suspends
// again, older versions recreate it. These tests hold for both: whatever
// instance the component renders with has to be live.
describe("hooks in a component that suspends again", () => {
	let scratch: HTMLDivElement;
	let suspender: ReturnType<typeof signal<Promise<void> | undefined>>;

	beforeEach(() => {
		scratch = document.createElement("div");
		suspender = signal<Promise<void> | undefined>(undefined);
	});

	afterEach(() => {
		render(null, scratch);
	});

	function Suspender() {
		if (suspender.value) throw suspender.value;
		return null;
	}

	async function suspend() {
		const deferred = defer();
		await act(async () => {
			suspender.value = deferred.promise;
			await tick();
		});
		expect(scratch.textContent).to.equal("loading");
		return deferred;
	}

	async function reveal(deferred: ReturnType<typeof defer>) {
		await act(async () => {
			suspender.value = undefined;
			deferred.resolve();
			await tick();
			await tick();
		});
	}

	function createCountModel() {
		const stats = { created: 0, disposed: 0 };
		const CountModel = createModel(() => {
			stats.created++;
			const count = signal(1);
			const doubled = signal(0);
			effect(() => {
				doubled.value = count.value * 2;
			});
			effect(() => () => {
				stats.disposed++;
			});
			return { count, doubled };
		});
		return { CountModel, stats };
	}

	it("keeps the effects of a useModel instance running", async () => {
		const { CountModel, stats } = createCountModel();
		let model!: InstanceType<typeof CountModel>;
		function App() {
			model = useModel(CountModel);
			if (suspender.value) throw suspender.value;
			return <p>{model.doubled.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback="loading">
					<App />
				</Suspense>,
				scratch
			);
		});
		expect(scratch.textContent).to.equal("2");

		await reveal(await suspend());
		expect(scratch.textContent).to.equal("2");

		await act(async () => {
			model.count.value = 5;
		});
		expect(scratch.textContent).to.equal("10");
		// Only instances the component no longer renders with are disposed.
		expect(stats.disposed).to.equal(stats.created - 1);

		await act(async () => {
			render(null, scratch);
			await tick();
		});
		expect(stats.disposed).to.equal(stats.created);
	});

	it("keeps a useModel instance alive when a sibling suspends", async () => {
		const { CountModel, stats } = createCountModel();
		let model!: InstanceType<typeof CountModel>;
		function Counter() {
			model = useModel(CountModel);
			return <p>{model.doubled.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback="loading">
					<Counter />
					<Suspender />
				</Suspense>,
				scratch
			);
		});

		await reveal(await suspend());
		await reveal(await suspend());

		await act(async () => {
			model.count.value = 5;
		});
		expect(scratch.textContent).to.equal("10");
		expect(stats.disposed).to.equal(stats.created - 1);
	});

	it("disposes a useModel instance that unmounts while suspended", async () => {
		const { CountModel, stats } = createCountModel();
		function Counter() {
			const model = useModel(CountModel);
			return <p>{model.doubled.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback="loading">
					<Counter />
					<Suspender />
				</Suspense>,
				scratch
			);
		});

		await suspend();
		await act(async () => {
			render(null, scratch);
			await tick();
		});
		expect(stats.created).to.equal(1);
		expect(stats.disposed).to.equal(1);
	});

	it("keeps an owned useAsyncComputed tracking its dependencies", async () => {
		const input = signal("a");
		let runs = 0;
		function App() {
			const result = useAsyncComputed(() => {
				runs++;
				return Promise.resolve(input.value);
			});
			if (suspender.value) throw suspender.value;
			return <p>{result.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback="loading">
					<App />
				</Suspense>,
				scratch
			);
			await tick();
		});
		expect(scratch.textContent).to.equal("a");

		await reveal(await suspend());
		expect(scratch.textContent).to.equal("a");

		await act(async () => {
			input.value = "b";
			await tick();
		});
		expect(scratch.textContent).to.equal("b");

		await act(async () => {
			render(null, scratch);
			await tick();
		});
		runs = 0;
		input.value = "c";
		await tick();
		expect(runs).to.equal(0);
	});

	it("stops an owned useAsyncComputed that unmounts while suspended", async () => {
		const input = signal("a");
		let runs = 0;
		function App() {
			const result = useAsyncComputed(() => {
				runs++;
				return Promise.resolve(input.value);
			});
			return <p>{result.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback="loading">
					<App />
					<Suspender />
				</Suspense>,
				scratch
			);
			await tick();
		});

		await suspend();
		await act(async () => {
			render(null, scratch);
			await tick();
		});
		runs = 0;
		input.value = "b";
		await tick();
		expect(runs).to.equal(0);
	});
});
