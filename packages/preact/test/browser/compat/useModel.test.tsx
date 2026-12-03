import {
	asyncComputed,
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

function defer<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(res => {
		resolve = res;
	});
	return { promise, resolve };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe("useModel in a boundary that suspends again", () => {
	let scratch: HTMLDivElement;
	let resource: ReturnType<
		typeof signal<{ promise: Promise<void>; done: boolean } | null>
	>;

	beforeEach(() => {
		scratch = document.createElement("div");
		resource = signal(null);
	});

	afterEach(() => {
		render(null, scratch);
	});

	function Suspender() {
		const current = resource.value;
		if (current && !current.done) throw current.promise;
		return null;
	}

	async function suspend() {
		const deferred = defer();
		const pending = { promise: deferred.promise, done: false };
		await act(async () => {
			resource.value = pending;
			await tick();
		});
		expect(scratch.textContent).to.equal("loading");
		return () => {
			pending.done = true;
			deferred.resolve();
		};
	}

	it("resumes the model before the next frame", async () => {
		const source = signal(1);
		const CountModel = createModel(() => {
			const doubled = signal(0);
			effect(() => {
				doubled.value = source.value * 2;
			});
			return { doubled };
		});
		function Counter() {
			const model = useModel(CountModel);
			return <p>{model.doubled.value}</p>;
		}

		await act(async () => {
			render(
				<Suspense fallback={<span>loading</span>}>
					<Counter />
					<Suspender />
				</Suspense>,
				scratch
			);
		});
		expect(scratch.textContent).to.equal("2");

		const reveal = await suspend();
		source.value = 5;
		reveal();
		// Microtasks only, so nothing scheduled for after paint has run.
		for (let i = 0; i < 50; i++) await Promise.resolve();
		expect(scratch.textContent).to.equal("10");
	});

	it("keeps a reader suspended on a pending async computed of the model", async () => {
		const user = defer<{ name: string }>();
		const UserModel = createModel(() => ({
			user: asyncComputed(() => user.promise),
		}));
		const seen: unknown[] = [];
		function Details({ model }: { model: InstanceType<typeof UserModel> }) {
			const result = useAsyncComputed(model.user, { suspend: true });
			seen.push(result.value);
			return <p>{result.value?.name}</p>;
		}
		function Page() {
			const model = useModel(UserModel);
			return (
				<Suspense fallback={<span>inner</span>}>
					<Details model={model} />
				</Suspense>
			);
		}

		await act(async () => {
			render(
				<Suspense fallback={<span>loading</span>}>
					<Page />
					<Suspender />
				</Suspense>,
				scratch
			);
			await tick();
		});
		expect(scratch.textContent).to.equal("inner");

		const reveal = await suspend();
		await act(async () => {
			reveal();
			await tick();
		});
		await act(tick);
		expect(scratch.textContent).to.equal("inner");

		await act(async () => {
			user.resolve({ name: "Ada" });
			await tick();
		});
		await act(tick);
		expect(scratch.textContent).to.equal("Ada");
		expect(seen).not.to.include(undefined);
	});
});
