import {
	signal,
	computed,
	effect,
	createModel,
	asyncComputed,
	type AsyncComputedSignal,
} from "@preact/signals-core";
import { useModel, useAsyncComputed } from "@preact/signals-react/runtime";
import { createElement, Suspense } from "react";
import * as ReactDOMServer from "react-dom/server";
import { Writable } from "node:stream";
import { describe, it, expect, vi } from "vitest";

const { renderToString, renderToPipeableStream } = ReactDOMServer as any;

function renderToStream(element: JSX.Element): Promise<string> {
	return new Promise((resolve, reject) => {
		let html = "";
		const out = new Writable({
			write(chunk, _encoding, callback) {
				html += chunk;
				callback();
			},
		});
		out.on("finish", () => resolve(html));
		const { pipe } = renderToPipeableStream(element, {
			onAllReady() {
				pipe(out);
			},
			onShellError: reject,
			onError: reject,
		});
	});
}

describe("useModel on the server", () => {
	it("does not leave model effects subscribed after renderToString", () => {
		const count = signal(1);
		const spy = vi.fn();
		const Model = createModel(() => {
			effect(() => spy(count.value));
			return { doubled: computed(() => count.value * 2) };
		});

		function App() {
			const model = useModel(Model);
			return <p>{model.doubled.value}</p>;
		}

		expect(renderToString(<App />)).to.match(/^<p[^>]*>2<\/p>$/);
		expect(spy).toHaveBeenCalledTimes(1);

		count.value = 2;
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it.skipIf(!renderToPipeableStream)(
		"does not leave model effects subscribed after streaming",
		async () => {
			const count = signal(1);
			const spy = vi.fn();
			const Model = createModel(() => {
				effect(() => spy(count.value));
				return {
					data: asyncComputed(async () => {
						await new Promise(r => setTimeout(r, 1));
						return "loaded";
					}),
				};
			});

			function Child({ data: source }: { data: AsyncComputedSignal<string> }) {
				const data = useAsyncComputed(source, { suspend: true });
				return <p>{data.value}</p>;
			}

			function App() {
				const model = useModel(Model);
				return (
					<Suspense fallback={<p>loading</p>}>
						<Child data={model.data} />
					</Suspense>
				);
			}

			expect(await renderToStream(<App />)).to.contain("<p>loaded</p>");
			expect(spy).toHaveBeenCalledTimes(1);

			count.value = 2;
			expect(spy).toHaveBeenCalledTimes(1);
		}
	);
});
