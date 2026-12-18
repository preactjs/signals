import {
	computed,
	useComputed,
	useSignalEffect,
	Signal,
	signal,
	useSignal,
} from "@preact/signals";
import type { ReadonlySignal } from "@preact/signals";
import {
	createElement,
	isValidElement,
	createRef,
	render,
	createContext,
	Component,
} from "preact";
import type { ComponentChildren, FunctionComponent, JSX, VNode } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { setupRerender, act } from "preact/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const sleep = (ms?: number) => new Promise(r => setTimeout(r, ms));

describe("@preact/signals", () => {
	let scratch: HTMLDivElement;
	let rerender: () => void;

	beforeEach(() => {
		scratch = document.createElement("div");
		rerender = setupRerender();
	});

	afterEach(() => {
		render(null, scratch);
	});

	describe("inheritance", () => {
		it("should have signals inherit from Signal", () => {
			expect(signal(0)).to.be.instanceof(Signal);
		});

		it("should have computed inherit from Signal", () => {
			expect(computed(() => 0)).to.be.instanceof(Signal);
		});
	});

	it("should use Preact's VNode marker for signals and computeds", () => {
		const count = signal(2);
		const doubled = computed(() => count.value * 2);
		const marker = createElement("span", null).constructor;

		expect(count.constructor).to.equal(marker);
		expect(doubled.constructor).to.equal(marker);
		expect(isValidElement(count)).to.equal(true);
		expect(isValidElement(doubled)).to.equal(true);

		render(
			<div>
				{count}/{doubled}
			</div>,
			scratch
		);
		expect(scratch.textContent).to.equal("2/4");
		act(() => {
			count.value = 3;
		});
		expect(scratch.textContent).to.equal("3/6");
	});

	describe("SignalValue bindings", () => {
		it("should render text without signals", () => {
			render(<span>test</span>, scratch);
			const span = scratch.firstChild;
			const text = span?.firstChild;
			expect(text).to.have.property("data", "test");
		});

		it("should render Signals as SignalValue", () => {
			const sig = signal("test");
			render(<span>{sig}</span>, scratch);
			const span = scratch.firstChild;
			expect(span).to.have.property("firstChild").that.is.an.instanceOf(Text);
			const text = span?.firstChild;
			expect(text).to.have.property("data", "test");
		});

		it("should update Signal-based SignalValue (no parent component)", async () => {
			const sig = signal("test");
			render(<span>{sig}</span>, scratch);

			const text = scratch.firstChild!.firstChild!;
			expect(text).to.have.property("data", "test");

			act(() => {
				sig.value = "changed";
			});

			// should not remount/replace SignalValue
			expect(scratch.firstChild!.firstChild!).to.equal(text);
			// should update the text in-place
			expect(text).to.have.property("data", "changed");
		});

		it("should update Signal-based SignalValue (in a parent component)", async () => {
			const sig = signal("test");
			const spy = vi.fn();
			function App({ x }: { x: typeof sig }) {
				spy();
				return <span>{x}</span>;
			}
			render(<App x={sig} />, scratch);
			spy.mockClear();

			const text = scratch.firstChild!.firstChild!;
			expect(text).to.have.property("data", "test");

			act(() => {
				sig.value = "changed";
			});

			// should not remount/replace SignalValue
			expect(scratch.firstChild!.firstChild!).to.equal(text);
			// should update the text in-place
			expect(text).to.have.property("data", "changed");

			await sleep();
			expect(spy).not.toHaveBeenCalled();
		});

		it("should support swapping Signals in SignalValue positions", async () => {
			const sig = signal("test");
			const spy = vi.fn();
			function App({ x }: { x: typeof sig }) {
				spy();
				return <span>{x}</span>;
			}

			act(() => {
				render(<App x={sig} />, scratch);
			});
			spy.mockClear();

			const text = scratch.firstChild!.firstChild!;
			expect(text).to.have.property("data", "test");

			const sig2 = signal("different");
			act(() => {
				render(<App x={sig2} />, scratch);
			});
			expect(spy).toHaveBeenCalled();
			spy.mockClear();

			// should not remount/replace SignalValue
			expect(scratch.firstChild!.firstChild!).to.equal(text);
			// should update the text in-place
			expect(text).to.have.property("data", "different");

			await sleep();
			expect(spy).not.toHaveBeenCalled();

			act(() => {
				sig.value = "changed old signal";
			});

			await sleep();
			expect(spy).not.toHaveBeenCalled();
			// the text should _not_ have changed:
			expect(text).to.have.property("data", "different");

			act(() => {
				sig2.value = "changed";
			});

			expect(scratch.firstChild!.firstChild!).to.equal(text);
			expect(text).to.have.property("data", "changed");

			await sleep();
			expect(spy).not.toHaveBeenCalled();
		});

		it("should support rendering JSX in SignalValue positions", async () => {
			const sig = signal(<span>test</span>);
			function App({ x }: { x: typeof sig }) {
				return <span>{x}</span>;
			}

			render(<App x={sig} />, scratch);

			const text = scratch.firstChild!.firstChild!;

			expect(text.textContent).to.equal("test");
			expect(text).to.be.an.instanceOf(HTMLSpanElement);
			expect(text).to.have.property("firstChild").that.is.an.instanceOf(Text);
		});

		it("JSX in SignalValue should be reactive", async () => {
			const sig = signal(<span>test</span>);
			const spy = vi.fn();
			function App({ x }: { x: typeof sig }) {
				spy();
				return <span>{x}</span>;
			}

			render(<App x={sig} />, scratch);
			expect(spy).toHaveBeenCalledOnce();
			spy.mockClear();

			const text = scratch.firstChild!.firstChild!;

			expect(text.textContent).to.equal("test");
			expect(text).to.be.an.instanceOf(HTMLSpanElement);
			expect(text).to.have.property("firstChild").that.is.an.instanceOf(Text);

			act(() => {
				sig.value = <div>a</div>;
			});
			expect(spy).not.toHaveBeenCalledOnce();
			expect(scratch.firstChild!.firstChild!.textContent!).to.equal("a");
		});

		it("should support swapping between JSX and string in SignalValue positions", async () => {
			const sig = signal<JSX.Element | string>(<span>test</span>);
			function App({ x }: { x: typeof sig }) {
				return <span>{x}</span>;
			}

			render(<App x={sig} />, scratch);

			let text = scratch.firstChild!.firstChild!;

			expect(text.textContent).to.equal("test");
			expect(text).to.be.an.instanceOf(HTMLSpanElement);
			expect(text).to.have.property("firstChild").that.is.an.instanceOf(Text);

			act(() => {
				sig.value = "a";
			});
			text = scratch.firstChild!.firstChild!;
			expect(text.nodeType).to.equal(Node.TEXT_NODE);
			expect(text.textContent).to.equal("a");

			act(() => {
				sig.value = "b";
			});
			expect(text.textContent).to.equal("b");

			act(() => {
				sig.value = <div>c</div>;
			});
			await sleep();
			text = scratch.firstChild!.firstChild!;

			expect(text).to.be.an.instanceOf(HTMLDivElement);
			expect(text.textContent).to.equal("c");
			act(() => {
				sig.value = <span>d</span>;
			});
			rerender();
			await sleep();

			text = scratch.firstChild!.firstChild!;
			expect(text).to.be.an.instanceOf(HTMLSpanElement);
			expect(text.textContent).to.equal("d");
		});

		describe.skipIf(typeof gc === "undefined")(
			"garbage collection",
			function () {
				it("should not hold on to references to signals and computeds after unmount", async () => {
					const sig = signal("test");

					let update: (content: VNode) => void;
					function App() {
						const [content, setContent] = useState(<div>{sig}</div>);
						update = setContent;
						return content;
					}

					render(<App />, scratch);
					expect(scratch.firstChild!.firstChild!).to.have.property(
						"data",
						"test"
					);

					let ref: WeakRef<ReadonlySignal>;
					(function () {
						// Create a new computed inside a new IIFE scope, so that
						// we can explicitly hold a _only_ weak reference to it.
						const c = computed(() => sig.value + " computed");
						ref = new WeakRef(c);

						// Mount the new computed to App. Wrap it inside <span> so that `c`
						// will get unmounted when we replace the spans with divs later.
						act(() => update(<span>{c}</span>));
					})();

					expect(scratch.firstChild!.firstChild!).to.have.property(
						"data",
						"test computed"
					);

					act(() => update(<div>{sig}</div>));
					expect(scratch.firstChild!.firstChild!).to.have.property(
						"data",
						"test"
					);

					// Ensure that the computed has a chance to get GC'd.
					(gc as () => void)();
					await sleep(0);
					(gc as () => void)();
					expect(ref.deref()).to.be.undefined;
				});
			}
		);
	});

	describe("Component bindings", () => {
		it("should subscribe to signals", () => {
			const sig = signal("foo");

			function App() {
				const value = sig.value;
				return <p>{value}</p>;
			}

			render(<App />, scratch);
			expect(scratch.textContent).to.equal("foo");

			sig.value = "bar";
			rerender();
			expect(scratch.textContent).to.equal("bar");
		});

		it('should not update signals that are "equal"', () => {
			const count = signal(0);
			const time = computed(() => (count.value < 2 ? count.value : "max"));
			let renders = 0;
			const Time = () => {
				const value = time.value;
				renders++;
				return <p>{value}</p>;
			};
			render(<Time />, scratch);
			expect(scratch.textContent).to.equal("0");
			expect(renders).to.equal(1);

			act(() => {
				count.value++;
			});
			expect(scratch.textContent).to.equal("1");
			expect(renders).to.equal(2);

			act(() => {
				count.value++;
			});
			expect(scratch.textContent).to.equal("max");
			expect(renders).to.equal(3);

			act(() => {
				count.value++;
			});
			expect(scratch.textContent).to.equal("max");
			expect(renders).to.equal(3);
		});

		it("should activate signal accessed in render", () => {
			const sig = signal(null);

			function App() {
				const arr = useComputed(() => {
					// trigger read
					sig.value;

					return [];
				});

				const str = arr.value.join(", ");
				return <p>{str}</p>;
			}

			const fn = () => render(<App />, scratch);
			expect(fn).not.to.throw;
		});

		it("should not subscribe to child signals", () => {
			const sig = signal("foo");

			function Child() {
				const value = sig.value;
				return <p>{value}</p>;
			}

			const spy = vi.fn();
			function App() {
				spy();
				return <Child />;
			}

			render(<App />, scratch);
			expect(scratch.textContent).to.equal("foo");

			sig.value = "bar";
			rerender();
			expect(spy).toHaveBeenCalledOnce();
		});

		it("should not subscribe to signals read by DOM property getters", () => {
			const tag = `x-signal-value-${Math.random().toString(36).slice(2)}`;

			class SignalValueElement extends HTMLElement {
				internalValue = signal("initial");

				get value() {
					return this.internalValue.value;
				}

				set value(value: string) {
					this.internalValue.value = value;
				}
			}

			customElements.define(tag, SignalValueElement);

			const renderSpy = vi.fn();
			function App() {
				renderSpy();
				return createElement(tag, { value: "initial render" });
			}

			render(<App />, scratch);
			const element = scratch.firstElementChild as SignalValueElement;
			expect(element.value).to.equal("initial render");
			renderSpy.mockClear();

			element.internalValue.value = "user edit";
			rerender();

			expect(renderSpy).not.toHaveBeenCalled();
			expect(element.value).to.equal("user edit");
		});

		it("should minimize rerenders when passing signals through context", () => {
			function spyOn<P = { children?: ComponentChildren }>(
				c: FunctionComponent<P>
			) {
				return vi.fn(c);
			}

			// Manually read signal value below so we can watch whether components rerender
			const Origin = spyOn(function Origin() {
				const origin = useContext(URLModelContext).origin;
				return <span>{origin.value}</span>;
			});

			const Pathname = spyOn(function Pathname() {
				const pathname = useContext(URLModelContext).pathname;
				return <span>{pathname.value}</span>;
			});

			const Search = spyOn(function Search() {
				const search = useContext(URLModelContext).search;
				return <span>{search.value}</span>;
			});

			// Never reads signal value during render so should never rerender
			const UpdateURL = spyOn(function UpdateURL() {
				const update = useContext(URLModelContext).update;
				return (
					<button
						onClick={() => {
							update(newURL => {
								newURL.search = newURL.search === "?a=1" ? "?a=2" : "?a=1";
							});
						}}
					>
						update
					</button>
				);
			});

			interface URLModel {
				origin: ReadonlySignal<string>;
				pathname: ReadonlySignal<string>;
				search: ReadonlySignal<string>;
				update(updater: (newURL: URL) => void): void;
			}

			// Also never reads signal value during render so should never rerender
			const URLModelContext = createContext<URLModel>(null as any);
			const URLModelProvider = spyOn(function SignalProvider({ children }) {
				const url = useSignal(new URL("https://domain.com/test?a=1"));
				const modelRef = useRef<URLModel | null>(null);

				if (modelRef.current == null) {
					modelRef.current = {
						origin: computed(() => url.value.origin),
						pathname: computed(() => url.value.pathname),
						search: computed(() => url.value.search),
						update(updater) {
							const newURL = new URL(url.value);
							updater(newURL);
							url.value = newURL;
						},
					};
				}

				return (
					<URLModelContext.Provider value={modelRef.current}>
						{children}
					</URLModelContext.Provider>
				);
			});

			function App() {
				return (
					<URLModelProvider>
						<p>
							<Origin />
							<Pathname />
							<Search />
						</p>
						<UpdateURL />
					</URLModelProvider>
				);
			}

			render(<App />, scratch);

			const url = scratch.querySelector("p")!;
			expect(url.textContent).to.equal("https://domain.com/test?a=1");
			expect(URLModelProvider).toHaveBeenCalledOnce();
			expect(Origin).toHaveBeenCalledOnce();
			expect(Pathname).toHaveBeenCalledOnce();
			expect(Search).toHaveBeenCalledOnce();

			scratch.querySelector("button")!.click();
			rerender();

			expect(url.textContent).to.equal("https://domain.com/test?a=2");
			expect(URLModelProvider).toHaveBeenCalledOnce();
			expect(Origin).toHaveBeenCalledOnce();
			expect(Pathname).toHaveBeenCalledOnce();
			expect(Search).toHaveBeenCalledTimes(2);
		});

		it("should not subscribe to computed signals only created and not used", () => {
			const sig = signal(0);
			const childSpy = vi.fn();
			const parentSpy = vi.fn();

			function Child({ num }: { num: ReadonlySignal<number> }) {
				childSpy();
				return <p>{num.value}</p>;
			}

			function Parent({ num }: { num: Signal<number> }) {
				parentSpy();
				const sig2 = useComputed(() => num.value + 1);
				return <Child num={sig2} />;
			}

			render(<Parent num={sig} />, scratch);
			expect(scratch.innerHTML).to.equal("<p>1</p>");
			expect(parentSpy).toHaveBeenCalledOnce();
			expect(childSpy).toHaveBeenCalledOnce();

			sig.value += 1;
			rerender();
			expect(scratch.innerHTML).to.equal("<p>2</p>");
			expect(parentSpy).toHaveBeenCalledOnce();
			expect(childSpy).toHaveBeenCalledTimes(2);
		});

		it("should properly subscribe and unsubscribe to conditionally rendered computed signals ", () => {
			const computedDep = signal(0);
			const renderComputed = signal(true);
			const renderSpy = vi.fn();
			const computer = vi.fn(() => computedDep.value + 1);

			function App() {
				renderSpy();
				const computed = useComputed(computer);
				return renderComputed.value ? <p>{computed.value}</p> : null;
			}

			render(<App />, scratch);
			expect(scratch.innerHTML).to.equal("<p>1</p>");
			expect(renderSpy).toHaveBeenCalledOnce();
			expect(computer).toHaveBeenCalledOnce();

			computedDep.value += 1;
			rerender();
			expect(scratch.innerHTML).to.equal("<p>2</p>");
			expect(renderSpy).toHaveBeenCalledTimes(2);
			expect(computer).toHaveBeenCalledTimes(2);

			renderComputed.value = false;
			rerender();
			expect(scratch.innerHTML).to.equal("");
			expect(renderSpy).toHaveBeenCalledTimes(3);
			expect(computer).toHaveBeenCalledTimes(2);

			computedDep.value += 1;
			rerender();
			expect(scratch.innerHTML).to.equal("");
			expect(renderSpy).toHaveBeenCalledTimes(3); // Should not be called again
			expect(computer).toHaveBeenCalledTimes(2); // Should not be called again
		});
	});

	describe("prop bindings", () => {
		it("should set the initial value of the checked property", () => {
			const s = signal(true);
			// @ts-ignore
			render(<input checked={s} />, scratch);

			expect(scratch.firstChild).to.have.property("checked", true);
			expect(s.value).to.equal(true);
		});

		it("should update the checked property on change", async () => {
			const s = signal(true);
			// @ts-ignore
			render(<input checked={s} />, scratch);

			expect(scratch.firstChild).to.have.property("checked", true);

			act(() => {
				s.value = false;
			});

			expect(scratch.firstChild).to.have.property("checked", false);
		});

		it("should dispose the updater when re-rendering without any signal props", async () => {
			const s = signal("bound");
			// @ts-ignore
			render(<input value={s} />, scratch);
			expect(scratch.firstChild).to.have.property("value", "bound");

			// Re-render the same element with no signal props at all.
			render(<input value="plain" />, scratch);
			expect(scratch.firstChild).to.have.property("value", "plain");

			// The old binding must be disposed; a write to the previously bound
			// signal must not clobber what Preact rendered.
			act(() => {
				s.value = "stale write";
			});
			await sleep();
			expect(scratch.firstChild).to.have.property("value", "plain");
		});

		it("should update props without re-rendering", async () => {
			const s = signal("initial");
			const spy = vi.fn();
			function Wrap() {
				spy();
				// @ts-ignore
				return <input value={s} />;
			}
			render(<Wrap />, scratch);
			spy.mockClear();

			expect(scratch.firstChild).to.have.property("value", "initial");

			act(() => {
				s.value = "updated";
			});

			expect(scratch.firstChild).to.have.property("value", "updated");

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();
			expect(spy).not.toHaveBeenCalled();

			act(() => {
				s.value = "second update";
			});

			expect(scratch.firstChild).to.have.property("value", "second update");

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();
			expect(spy).not.toHaveBeenCalled();
		});

		it("should set and update string style property", async () => {
			const style = signal("left: 10px");
			const spy = vi.fn();
			function Wrap() {
				spy();
				// @ts-ignore
				return <div style={style} />;
			}
			render(<Wrap />, scratch);
			spy.mockClear();

			const div = scratch.firstChild as HTMLDivElement;

			expect(div.style).to.have.property("left", "10px");

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();
			expect(spy).not.toHaveBeenCalled();

			act(() => {
				style.value = "left: 20px;";
			});

			expect(div.style).to.have.property("left", "20px");

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();
			expect(spy).not.toHaveBeenCalled();
		});

		it("should diff object style signals without rerendering", async () => {
			const style = signal<JSX.CSSProperties>({
				left: 10,
				opacity: 0.5,
				backgroundColor: "red",
				"--accent": "red",
			});
			const spy = vi.fn();
			function Wrap() {
				spy();
				return <div style={style} />;
			}
			render(<Wrap />, scratch);

			const div = scratch.firstChild as HTMLDivElement;
			expect(div.style.left).to.equal("10px");
			expect(div.style.opacity).to.equal("0.5");
			expect(div.style.backgroundColor).to.equal("red");
			expect(div.style.getPropertyValue("--accent")).to.equal("red");
			div.style.display = "block";
			spy.mockClear();

			act(() => {
				style.value = { left: 20, opacity: 0.75, "--accent": 2 };
			});

			expect(div.style.left).to.equal("20px");
			expect(div.style.opacity).to.equal("0.75");
			expect(div.style.backgroundColor).to.equal("");
			expect(div.style.getPropertyValue("--accent")).to.equal("2");
			expect(div.style.display).to.equal("block");
			act(() => {
				style.value = { left: 30, "--accent": null };
			});
			expect(div.style.left).to.equal("30px");
			expect(div.style.opacity).to.equal("");
			expect(div.style.getPropertyValue("--accent")).to.equal("");
			await sleep();
			expect(spy).not.toHaveBeenCalled();
		});

		it("should switch between string, object, and unset style signals", () => {
			const style = signal<string | JSX.CSSProperties | undefined>("top: 10px");
			function Wrap() {
				return <svg style={style} />;
			}
			render(<Wrap />, scratch);
			const svg = scratch.firstChild as SVGSVGElement;
			expect(svg.style.top).to.equal("10px");

			act(() => {
				style.value = { left: 20 };
			});
			expect(svg.style.top).to.equal("");
			expect(svg.style.left).to.equal("20px");

			act(() => {
				style.value = "top: 30px";
			});
			expect(svg.style.top).to.equal("30px");
			expect(svg.style.left).to.equal("");

			act(() => {
				style.value = undefined;
			});
			expect(svg.style.cssText).to.equal("");
		});

		it("should set updated signal prop values at most once", async () => {
			const s = signal("initial");
			const spy = vi.fn();
			function Wrap() {
				spy();
				// @ts-ignore
				return <span ariaLabel={s} ariaDescription={s.value} />;
			}
			render(<Wrap />, scratch);
			spy.mockClear();

			const span = scratch.firstElementChild as HTMLSpanElement;
			const ariaLabel = vi.fn();
			Object.defineProperty(span, "ariaLabel", {
				set: ariaLabel,
			});
			const ariaDescription = vi.fn();
			Object.defineProperty(span, "ariaDescription", {
				set: ariaDescription,
			});

			act(() => {
				s.value = "updated";
			});

			expect(spy).toHaveBeenCalledOnce();

			expect(ariaLabel).toHaveBeenCalledOnce();
			expect(ariaLabel).toHaveBeenCalledWith("updated");
			ariaLabel.mockClear();

			expect(ariaDescription).toHaveBeenCalledOnce();
			expect(ariaDescription).toHaveBeenCalledWith("updated");
			ariaDescription.mockClear();

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();

			expect(ariaLabel).not.toHaveBeenCalled();
			expect(ariaDescription).not.toHaveBeenCalled();

			act(() => {
				s.value = "second update";
			});

			expect(ariaLabel).toHaveBeenCalledOnce();
			expect(ariaLabel).toHaveBeenCalledWith("second update");
			ariaLabel.mockClear();

			expect(ariaDescription).toHaveBeenCalledOnce();
			expect(ariaDescription).toHaveBeenCalledWith("second update");
			ariaDescription.mockClear();

			// ensure the component was never re-rendered: (even after a tick)
			await sleep();

			expect(ariaLabel).not.toHaveBeenCalled();
			expect(ariaDescription).not.toHaveBeenCalled();
		});

		it("should set SVG values", async () => {
			const s = signal("scale(1 1)");

			function App() {
				return (
					<svg>
						<line
							// @ts-ignore
							transform={s}
						/>
					</svg>
				);
			}
			render(<App />, scratch);

			act(() => {
				// This should not crash
				s.value = "scale(1, 2)";
			});
		});

		// https://github.com/preactjs/signals/issues/781
		it("should handle empty string data-* attributes consistently", async () => {
			const s = signal("");
			const spy = vi.fn();

			function App() {
				spy();
				// @ts-ignore
				return <div data-text={s} />;
			}

			render(<App />, scratch);
			spy.mockReset();

			const div = scratch.firstChild as HTMLDivElement;

			expect(div.hasAttribute("data-text")).to.equal(true);
			expect(div.getAttribute("data-text")).to.equal("");

			act(() => {
				s.value = "test";
			});

			expect(div.getAttribute("data-text")).to.equal("test");
			expect(spy).not.toHaveBeenCalled();

			act(() => {
				s.value = "";
			});

			expect(div.hasAttribute("data-text")).to.equal(true);
			expect(div.getAttribute("data-text")).to.equal("");
			expect(spy).not.toHaveBeenCalled();
		});

		it("should handle empty string on regular attributes consistently", async () => {
			const s = signal("");
			const spy = vi.fn();

			function App() {
				spy();
				// @ts-ignore
				return <div title={s} />;
			}

			render(<App />, scratch);
			spy.mockReset();

			const div = scratch.firstChild as HTMLDivElement;

			expect(div.hasAttribute("title")).to.equal(true);
			expect(div.getAttribute("title")).to.equal("");

			act(() => {
				s.value = "test";
			});

			expect(div.getAttribute("title")).to.equal("test");
			expect(spy).not.toHaveBeenCalled();

			act(() => {
				s.value = "";
			});

			expect(div.hasAttribute("title")).to.equal(true);
			expect(div.getAttribute("title")).to.equal("");
			expect(spy).not.toHaveBeenCalled();
		});

		// https://github.com/preactjs/signals/issues/923
		it("should not re-apply unchanged signal props when parent rerenders", () => {
			const count = signal(0);
			const width = signal(200);

			function App() {
				return (
					<div>
						<p>{count.value}</p>
						{/* @ts-ignore */}
						<canvas width={width} />
					</div>
				);
			}

			render(<App />, scratch);

			const canvas = scratch.querySelector("canvas") as HTMLCanvasElement;
			const setAttributeSpy = vi.spyOn(canvas, "setAttribute");

			act(() => {
				count.value++;
			});

			// Parent rerendered but width signal didn't change — Preact must
			// not re-apply the attribute, otherwise non-idempotent setters
			// like canvas width/height (which reset the bitmap to transparent
			// even when the value is unchanged) would be triggered redundantly.
			const widthCalls = setAttributeSpy.mock.calls.filter(
				([name]) => name === "width"
			);
			expect(widthCalls).to.have.length(0);
		});

		// https://github.com/preactjs/signals/issues/923 — changed-signal variant:
		// the binding effect already wrote the new value to the DOM, so a later
		// parent rerender must not re-apply it either.
		it("should not re-apply signal props the binding effect already wrote when parent rerenders", () => {
			const count = signal(0);
			const width = signal(200);

			function App() {
				return (
					<div>
						<p>{count.value}</p>
						{/* @ts-ignore */}
						<canvas width={width} />
					</div>
				);
			}

			render(<App />, scratch);

			const canvas = scratch.querySelector("canvas") as HTMLCanvasElement;

			// The binding effect applies the new width directly to the DOM.
			act(() => {
				width.value = 300;
			});
			expect(canvas.getAttribute("width")).to.equal("300");

			const setAttributeSpy = vi.spyOn(canvas, "setAttribute");

			act(() => {
				count.value++;
			});

			const widthCalls = setAttributeSpy.mock.calls.filter(
				([name]) => name === "width"
			);
			expect(widthCalls).to.have.length(0);
		});

		it("should not strand the DOM at a stale value when a re-render reuses the node while a signal prop update is pending", async () => {
			const disabled = signal(false);
			const spy = vi.fn();

			function App({ n }: { n: number }) {
				spy();
				// App never reads disabled.value, so it does not re-render when
				// `disabled` changes — the prop-binding effect is the only updater.
				return (
					<div data-n={n}>
						{/* @ts-ignore */}
						<button disabled={disabled} />
					</div>
				);
			}

			render(<App n={1} />, scratch);
			const button = scratch.querySelector("button") as HTMLButtonElement;
			expect(button.disabled).to.equal(false);

			// The binding effect writes straight to the DOM; App never re-renders,
			// so Preact's recorded baseline (oldVNode.props.disabled) stays `false`.
			act(() => {
				disabled.value = true;
			});
			expect(button.disabled).to.equal(true);
			expect(spy).toHaveBeenCalledOnce();

			// Schedule the binding effect back to `false`, then re-render for an
			// unrelated reason (n changed) while that update is still pending.
			// Preact reuses the button and its prop diff compares the stale
			// baseline (false) against disabled.peek() (false) — and skips.
			disabled.value = false;
			render(<App n={2} />, scratch);
			expect(scratch.querySelector("button")).to.equal(button);

			// Let the pending binding effect flush.
			await sleep();

			expect(button.disabled).to.equal(false);
		});
	});

	describe("hooks mixed with signals", () => {
		it("should not have a stale currentComponent when an effect triggers a synchronous render", () => {
			const scratch2 = document.createElement("div");
			const sig = signal("foo");
			let setState: (v: string) => void;

			function Inner() {
				return <p>{sig.value}</p>;
			}

			function App() {
				const [state, _setState] = useState("initial");
				setState = _setState;

				useEffect(() => {
					render(<Inner />, scratch2);
				}, []);

				// This causes a crash because currentComponent._updateFlags is gone
				useComputed(() => {});

				return (
					<div>
						{state} {sig.value}
					</div>
				);
			}

			render(<App />, scratch);
			expect(scratch.innerHTML).to.equal("<div>initial foo</div>");

			// Update state — triggers a re-render.
			// options._render will flush the pending effect which calls
			// render(<Inner />, scratch2). This synchronous render overwrites
			// currentComponent via the nested RENDER/DIFFED hooks.
			act(() => {
				setState!("updated");
			});
			expect(scratch.innerHTML).to.equal("<div>updated foo</div>");
			expect(scratch2.innerHTML).to.equal("<p>foo</p>");

			act(() => {
				sig.value = "bar";
			});
			expect(scratch.innerHTML).to.equal("<div>updated bar</div>");
		});

		it("should not have a stale currentComponent when a signal effect triggers a synchronous render", () => {
			const scratch2 = document.createElement("div");
			const sig = signal("foo");
			let setState: (v: string) => void;

			function Inner({ state }: { state: string }) {
				return <p>{state}</p>;
			}

			function App() {
				const [state, _setState] = useState("initial");
				setState = _setState;

				// useSignalEffect wraps useEffect, so the outer useEffect
				// gets flushed during options._render. When it fires, it
				// creates a signal effect() that immediately invokes the
				// callback, doing a synchronous render to another root.
				useSignalEffect(() => {
					render(<Inner state={sig.value} />, scratch2);
				});

				// This causes a crash because currentComponent._updateFlags is gone
				useComputed(() => {});

				return (
					<div>
						{state} {sig.value}
					</div>
				);
			}

			render(<App />, scratch);
			expect(scratch.innerHTML).to.equal("<div>initial foo</div>");

			act(() => {
				setState!("updated");
			});
			expect(scratch.innerHTML).to.equal("<div>updated foo</div>");
			expect(scratch2.innerHTML).to.equal("<p>foo</p>");

			act(() => {
				sig.value = "bar";
			});
			expect(scratch.innerHTML).to.equal("<div>updated bar</div>");
		});

		it("should not have a stale currentComponent when an already-setup signal effect fires during render", () => {
			const scratch2 = document.createElement("div");
			const sig = signal("foo");
			const dep = signal(0);
			let setState: (v: string) => void;

			function Inner() {
				return <p>{dep.value}</p>;
			}

			function App() {
				const [state, _setState] = useState("initial");
				setState = _setState;

				// Signal effect is set up on mount and tracks dep.
				// When dep changes synchronously during a render flush,
				// this fires immediately, doing a synchronous render.
				useSignalEffect(() => {
					dep.value;
					render(<Inner />, scratch2);
				});

				// Regular useEffect that bumps dep on mount.
				// When flushed during options._render (from a state-driven
				// re-render), it changes dep, which fires the signal effect.
				useEffect(() => {
					dep.value = dep.peek() + 1;
				}, []);

				useComputed(() => {});

				return (
					<div>
						{state} {sig.value}
					</div>
				);
			}

			render(<App />, scratch);
			expect(scratch.innerHTML).to.equal("<div>initial foo</div>");

			// The useSignalEffect's useEffect and the regular useEffect
			// are both pending. When options._render flushes them:
			// 1. useSignalEffect's useEffect fires → creates effect() →
			//    immediately runs, reads dep (0), does sync render
			// 2. useEffect fires → dep.value = 1 → signal effect fires
			//    synchronously → sync render again → corrupts currentComponent
			// 3. App renders → useComputed accesses stale currentComponent
			act(() => {
				setState!("updated");
			});
			expect(scratch.innerHTML).to.equal("<div>updated foo</div>");

			act(() => {
				sig.value = "bar";
			});
			expect(scratch.innerHTML).to.equal("<div>updated bar</div>");
		});

		it("signals should not stop context from propagating", () => {
			const ctx = createContext({ test: "should-not-exist" });
			let update: any;

			function Provider(props: any) {
				const [test, setTest] = useState("foo");
				update = setTest;
				return <ctx.Provider value={{ test }}>{props.children}</ctx.Provider>;
			}

			const s = signal("baz");
			function Test() {
				const value = useContext(ctx);
				return (
					<p>
						{value.test} {s.value}
					</p>
				);
			}

			function App() {
				return (
					<Provider>
						<Test />
					</Provider>
				);
			}

			render(<App />, scratch);

			expect(scratch.innerHTML).to.equal("<p>foo baz</p>");
			act(() => {
				update("bar");
			});
			expect(scratch.innerHTML).to.equal("<p>bar baz</p>");
		});
	});

	describe("useSignalEffect()", () => {
		it("should be invoked after commit", async () => {
			const ref = createRef();
			const sig = signal("foo");
			const spy = vi.fn();
			let count = 0;

			function App() {
				useSignalEffect(() => {
					spy(
						sig.value,
						ref.current,
						ref.current.getAttribute("data-render-id")
					);
				});
				return (
					<p ref={ref} data-render-id={count++}>
						{sig.value}
					</p>
				);
			}

			act(() => {
				render(<App />, scratch);
			});
			expect(scratch.textContent).to.equal("foo");
			// expect(spy).not.toHaveBeenCalled();
			expect(spy).toHaveBeenCalledOnce();
			expect(spy).toHaveBeenCalledWith("foo", scratch.firstElementChild, "0");

			spy.mockClear();

			act(() => {
				sig.value = "bar";
			});

			expect(scratch.textContent).to.equal("bar");

			expect(spy).toHaveBeenCalledOnce();
			expect(spy).toHaveBeenCalledWith("bar", scratch.firstElementChild, "1");
		});

		it("should invoke any returned cleanup function for updates", async () => {
			const ref = createRef();
			const sig = signal("foo");
			const spy = vi.fn();
			const cleanup = vi.fn();
			let count = 0;

			function App() {
				useSignalEffect(() => {
					const id = ref.current.getAttribute("data-render-id");
					const value = sig.value;
					spy(value, ref.current, id);
					return () => {
						cleanup(value, ref.current, id);
					};
				});
				return (
					<p ref={ref} data-render-id={count++}>
						{sig.value}
					</p>
				);
			}

			act(() => {
				render(<App />, scratch);
			});

			expect(cleanup).not.toHaveBeenCalled();
			expect(spy).toHaveBeenCalledOnce();
			expect(spy).toHaveBeenCalledWith("foo", scratch.firstElementChild, "0");
			spy.mockClear();

			act(() => {
				sig.value = "bar";
			});

			expect(scratch.textContent).to.equal("bar");

			const child = scratch.firstElementChild;
			expect(cleanup).toHaveBeenCalledOnce();
			expect(cleanup).toHaveBeenCalledWith("foo", child, "0");
			expect(spy).toHaveBeenCalledOnce();
			expect(spy).toHaveBeenCalledWith("bar", child, "1");
		});

		it("should invoke any returned cleanup function for unmounts", async () => {
			const ref = createRef();
			const sig = signal("foo");
			const spy = vi.fn();
			const cleanup = vi.fn();

			function App() {
				useSignalEffect(() => {
					const value = sig.value;
					const el = ref.current;
					spy(value, el);
					return () => cleanup(value, el);
				});
				return <p ref={ref}>{sig.value}</p>;
			}

			act(() => {
				render(<App />, scratch);
			});

			const child = scratch.firstElementChild;

			expect(cleanup).not.toHaveBeenCalled();
			expect(spy).toHaveBeenCalledOnce();
			expect(spy).toHaveBeenCalledWith("foo", child);
			spy.mockClear();

			act(() => {
				render(null, scratch);
			});

			expect(spy).not.toHaveBeenCalled();
			expect(cleanup).toHaveBeenCalledOnce();
			expect(cleanup).toHaveBeenCalledWith("foo", child);
		});
		it("should not re-run for a component the same update unmounted", async () => {
			const sig = signal<{ name: string } | null>({ name: "foo" });
			const spy = vi.fn();

			function Child() {
				useSignalEffect(() => {
					spy(sig.value && sig.value.name);
				});
				return <p>{sig.value!.name}</p>;
			}
			function App() {
				return <div>{sig.value ? <Child /> : "none"}</div>;
			}

			render(<App />, scratch);
			await sleep(100);
			expect(spy).toHaveBeenCalledOnce();
			spy.mockClear();

			// Unmounts Child and notifies its effect. Preact 11 runs the passive
			// cleanup that disposes the effect after paint, so the queued re-run
			// must not reach the unmounted component.
			sig.value = null;
			rerender();
			await sleep(150);

			expect(scratch.innerHTML).to.equal("<div>none</div>");
			expect(spy).not.toHaveBeenCalled();
		});
	});

	// TODO: add test when we upgrade lockfile and Preact to latest
	it.skip("Should take hooks-state settling in account", () => {
		const renderSpy = vi.fn();
		const Context = createContext({
			addModal: () => {},
			removeModal: () => {},
		});

		function ModalProvider(props: any) {
			let [modalCount, setModalCount] = useState(0);
			renderSpy(modalCount);
			let context = {
				modalCount,
				addModal() {
					setModalCount(count => count + 1);
				},
				removeModal() {
					setModalCount(count => count - 1);
				},
			};

			return (
				<Context.Provider value={context}>{props.children}</Context.Provider>
			);
		}

		function useModal() {
			let context = useContext(Context);
			useEffect(() => {
				context.addModal();
				return () => {
					context.removeModal();
				};
			}, [context]);
		}

		function Popover() {
			useModal();
			return <div>Popover</div>;
		}

		function App() {
			return (
				<ModalProvider>
					<Popover />
				</ModalProvider>
			);
		}

		act(() => {
			render(<App />, scratch);
		});

		expect(renderSpy).toHaveBeenCalledTimes(2);
	});

	it("Array based signals should maintain reactivity", () => {
		const count = signal([1, 2, 3].map(i => <div>{i}</div>));

		function App() {
			return <div>{count}</div>;
		}

		act(() => {
			render(<App />, scratch);
		});
		expect(scratch.innerHTML).to.equal(
			"<div><div>1</div><div>2</div><div>3</div></div>"
		);

		act(() => {
			count.value = [4, 5, 6].map(i => <div>{i}</div>);
		});
		expect(scratch.innerHTML).to.equal(
			"<div><div>4</div><div>5</div><div>6</div></div>"
		);
	});

	describe("Preact class Component", () => {
		it("should support reading signal in class component constructor", async () => {
			const count = signal(1);
			const spy = vi.fn();

			class App extends Component<{ x: number }, unknown> {
				constructor(props: { x: number }) {
					super(props);
					spy("constructor:" + count.value);
				}

				componentWillMount() {
					spy("willmount:" + count.value);
				}

				render() {
					return <div>{count}</div>;
				}
			}
			expect(() =>
				act(() => {
					render(<App x={1} />, scratch);
					count.value = 2;
					rerender();
				})
			).not.to.throw();
			expect(scratch.innerHTML).to.equal("<div>2</div>");
			expect(spy).toHaveBeenCalledTimes(2);
			expect(spy).toHaveBeenCalledWith("constructor:1");
			expect(spy).toHaveBeenCalledWith("willmount:1");
		});
	});

	// #773
	it("should not cause infinite recursion when traversing Signal props", () => {
		const sig = signal("test");
		const props = (sig as any).props;
		expect(props.data).not.to.equal(sig);
		expect(props.data.value).to.equal("test");
		const visited = new Set<object>();
		function traverse(obj: unknown, depth = 0): void {
			if (depth > 100) throw new Error("Possible infinite recursion detected");
			if (obj == null || typeof obj !== "object") return;
			if (visited.has(obj)) return;
			visited.add(obj);
			for (const key of Object.keys(obj as object)) {
				traverse((obj as any)[key], depth + 1);
			}
		}
		expect(() => traverse(props)).not.to.throw();
	});
});
