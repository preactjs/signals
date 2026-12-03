import {
	options,
	Component,
	createElement,
	isValidElement,
	Fragment,
} from "preact";
import { useRef, useMemo, useEffect, useLayoutEffect } from "preact/hooks";
import {
	signal,
	computed,
	batch,
	effect,
	action,
	createModel,
	asyncComputed,
	type AsyncComputedFn,
	type AsyncComputedSignal,
	type Model,
	type ModelConstructor,
	type ModelFactory,
	Signal,
	type ReadonlySignal,
	untracked,
	SignalOptions,
	EffectOptions,
} from "@preact/signals-core";
import {
	VNode,
	OptionsTypes,
	HookFn,
	Effect,
	PropertyUpdater,
	AugmentedComponent,
	AugmentedElement as Element,
} from "./internal";

export {
	signal,
	computed,
	batch,
	effect,
	action,
	asyncComputed,
	type AsyncComputedFn,
	type AsyncComputedSignal,
	type Model,
	type ModelConstructor,
	type ModelFactory,
	createModel,
	Signal,
	type ReadonlySignal,
	untracked,
};

const DEVTOOLS_ENABLED =
	typeof window !== "undefined" && !!window.__PREACT_SIGNALS_DEVTOOLS__;

const HAS_PENDING_UPDATE = 1 << 0;
const HAS_HOOK_STATE = 1 << 1;
const HAS_COMPUTEDS = 1 << 2;
const IS_UNMOUNTED = 1 << 3;

let oldNotify: (this: Effect) => void,
	effectsQueue: Array<Effect> = [],
	domQueue: Array<Effect> = [];

// Capture the original `Effect.prototype._notify` method so that we can install
// custom `._notify`s for each different use-case but still call the original
// implementation in the end. Dispose the temporary effect immediately afterwards.
effect(function (this: Effect) {
	oldNotify = this._notify;
})();

// Install a Preact options hook
function hook<T extends OptionsTypes>(hookName: T, hookFn: HookFn<T>) {
	// @ts-ignore-next-line private options hooks usage
	options[hookName] = hookFn.bind(null, options[hookName] || (() => {}));
}

let currentComponent: AugmentedComponent | undefined;
let finishUpdate: (() => void) | undefined;

function setCurrentUpdater(updater?: Effect) {
	// end tracking for the current update:
	if (finishUpdate) {
		const finish = finishUpdate;
		finishUpdate = undefined;
		finish();
	}
	// start tracking the new update:
	finishUpdate = updater && updater._start();
}

/**
 * Make a component the owner of something its hooks memoized, and return the
 * cleanup for the effect this is called from.
 *
 * Since Preact 11.0.1 a parked Suspense tree cleans up its effects and runs
 * them again on reveal while memoized hook state survives. An effect cleanup
 * that disposes would leave the component using a disposed instance, so the
 * unmount hook disposes instead.
 */
function own(component: AugmentedComponent | undefined, dispose: () => void) {
	if (!component) return dispose;

	const hooks = component.__H;
	const owned = component._owned || (component._owned = []);
	if (owned.indexOf(dispose) < 0) owned.push(dispose);

	return () => {
		// Older versions throw the hook state of a parked tree away right after
		// this cleanup and never unmount it. Hot reloading can reset it too.
		queueMicrotask(() => {
			const owned = component._owned;
			const index = owned ? owned.indexOf(dispose) : -1;
			if (index >= 0 && component.__H !== hooks) {
				owned!.splice(index, 1);
				dispose();
			}
		});
	};
}

function disposeOwned(component: AugmentedComponent) {
	const owned = component._owned;
	if (owned) {
		component._owned = undefined;
		let error: unknown;
		let hasErrored = false;
		for (let i = 0; i < owned.length; i++) {
			try {
				owned[i]();
			} catch (err) {
				error = err;
				hasErrored = true;
			}
		}
		// @ts-ignore-next-line private options hooks usage
		if (hasErrored) options[OptionsTypes.CATCH_ERROR](error, component.__v);
	}
}

function createUpdater(update: () => void, name: string) {
	let updater!: Effect;
	effect(
		function (this: Effect) {
			updater = this;
		},
		{ name }
	);
	updater._callback = update;
	return updater;
}

/** @todo This may be needed for complex prop value detection. */
// function isSignalValue(value: any): value is Signal {
// 	if (typeof value !== "object" || value == null) return false;
// 	if (value instanceof Signal) return true;
// 	// @TODO: uncomment this when we land Reactive (ideally behind a brand check)
// 	// for (let i in value) if (value[i] instanceof Signal) return true;
// 	return false;
// }

/**
 * A wrapper component that renders a Signal directly as a Text node.
 * @todo: in Preact 11, just decorate Signal with `type:null`
 */
function SignalValue(this: AugmentedComponent, { data }: { data: Signal }) {
	// hasComputeds.add(this);

	// Store the props.data signal in another signal so that
	// passing a new signal reference re-runs the text computed:
	const currentSignal = useSignal(data);
	currentSignal.name = "ReactiveDom";
	currentSignal.value = data;

	const [isText, s] = useMemo(() => {
		let self = this;
		// mark the parent component as having computeds so it gets optimized
		let v = this.__v;
		while ((v = v.__!)) {
			if (v.__c) {
				v.__c._updateFlags |= HAS_COMPUTEDS;
				break;
			}
		}

		const wrappedSignal = computed(() => {
			let s = currentSignal.value.value;
			return s === 0 ? 0 : s === true ? "" : s || "";
		});

		const isText = computed(
			() =>
				!Array.isArray(wrappedSignal.value) &&
				!isValidElement(wrappedSignal.value)
		);
		// Update text nodes directly without rerendering when the new value
		// is also text.
		const dispose = effect(function (this: Effect) {
			this._notify = notifyDomUpdates;

			// Subscribe to wrappedSignal updates only when its values are text...
			if (isText.value) {
				// ...but regardless of `self.base`'s current value, as it can be
				// undefined before mounting or a non-text node. In both of those cases
				// the update gets handled by a full rerender.
				const value = wrappedSignal.value;
				if (self.__v && self.__v.__e && self.__v.__e.nodeType === 3) {
					(self.__v.__e as Text).data = value;
				}
			}
		});

		// Piggyback this._updater's disposal to ensure that the text updater effect
		// above also gets disposed on unmount.
		const oldDispose = this._updater!._dispose;
		this._updater!._dispose = function () {
			dispose();
			oldDispose.call(this);
		};

		return [isText, wrappedSignal];
	}, []);

	// Rerender the component whenever `data.value` changes from a VNode
	// to another VNode, from text to a VNode, or from a VNode to text.
	// That is, everything else except text-to-text updates.
	//
	// This also ensures that the backing DOM node types gets updated to
	// text nodes and back when needed.
	//
	// For text-to-text updates, `.peek()` is used to skip full rerenders,
	// leaving them to the optimized path above.
	return isText.value ? s.peek() : s.value;
}

SignalValue.displayName = "ReactiveTextNode";

Object.defineProperties(Signal.prototype, {
	constructor: {
		configurable: true,
		value: createElement(Fragment, null).constructor,
	},
	type: { configurable: true, value: SignalValue },
	props: {
		configurable: true,
		get() {
			const s: Signal = this;
			return {
				data: {
					get value() {
						return s.value;
					},
				},
			};
		},
	},
	// Setting a VNode's _depth to 1 forces Preact to clone it before modifying:
	// https://github.com/preactjs/preact/blob/d7a433ee8463a7dc23a05111bb47de9ec729ad4d/src/diff/children.js#L77
	// @todo remove this for Preact 11
	__b: { configurable: true, value: 1 },
});

/** Inject low-level property/attribute bindings for Signals into Preact's diff */
hook(OptionsTypes.DIFF, (old, vnode) => {
	// A component's tracking scope ends when its render function returns. The
	// next VNode's DIFF hook is the first opportunity to stop tracking before
	// Preact begins reconciling the returned VNode.
	setCurrentUpdater();
	currentComponent = undefined;

	if (typeof vnode.type === "string") {
		let signalProps: Record<string, any> | undefined;

		let props = vnode.props;
		for (let i in props) {
			if (i === "children") continue;

			let value = props[i];
			if (value instanceof Signal) {
				if (!signalProps) vnode.__np = signalProps = {};
				signalProps[i] = value;
				props[i] = value.peek();
			}
		}
	}

	old(vnode);
});

/** Set up Updater before rendering a component */
hook(OptionsTypes.RENDER, (old, vnode) => {
	old(vnode);
	// Ignore the Fragment inserted by preact.createElement().
	if (vnode.type !== Fragment) {
		setCurrentUpdater();

		let updater: Effect | undefined;

		let component = vnode.__c;
		if (component) {
			component._updateFlags &= ~HAS_PENDING_UPDATE;

			updater = component._updater;
			if (updater === undefined) {
				component._updater = updater = createUpdater(
					createComponentUpdateCallback(component),
					typeof vnode.type === "function"
						? vnode.type.displayName || vnode.type.name
						: ""
				);
			}
		}

		currentComponent = component;
		setCurrentUpdater(updater);
	}
});

function createComponentUpdateCallback(component: AugmentedComponent) {
	return function (this: Effect) {
		if (DEVTOOLS_ENABLED) this._debugCallback?.call(this);
		component._updateFlags |= HAS_PENDING_UPDATE;
		component.setState({});
	};
}

/** Finish current updater if a component errors */
hook(OptionsTypes.CATCH_ERROR, (old, error, vnode, oldVNode) => {
	setCurrentUpdater();
	currentComponent = undefined;
	old(error, vnode, oldVNode);
});

/** Finish current updater after rendering any VNode */
hook(OptionsTypes.DIFFED, (old, vnode) => {
	setCurrentUpdater();
	currentComponent = undefined;

	let dom: Element;

	// vnode._dom is undefined during string rendering,
	// so we use this to skip prop subscriptions during SSR.
	if (typeof vnode.type === "string" && (dom = vnode.__e as Element)) {
		let props = vnode.__np;
		let renderedProps = vnode.props;
		let updaters = dom._updaters;
		if (updaters) {
			// Dispose updaters for props that are no longer bound to a signal.
			// This must also run when the re-render carried no signal props at
			// all (`vnode.__np` is undefined), otherwise the stale updater stays
			// subscribed and keeps writing the old signal's values into the DOM.
			for (let prop in updaters) {
				let updater = updaters[prop];
				if (updater !== undefined && (!props || !(prop in props))) {
					updater._dispose();
					// @todo we could just always invoke _dispose() here
					updaters[prop] = undefined;
				}
			}
		}

		if (props) {
			if (!updaters) {
				updaters = {};
				dom._updaters = updaters;
			}

			for (let prop in props) {
				let updater = updaters[prop];
				let signal = props[prop];
				if (updater === undefined) {
					updater = createPropUpdater(dom, prop, signal, renderedProps);
					updaters[prop] = updater;
				} else {
					updater._update(signal, renderedProps);
				}
			}
		}
	}
	old(vnode);
});

function createPropUpdater(
	dom: Element,
	prop: string,
	propSignal: Signal,
	props: Record<string, any>
): PropertyUpdater {
	const setAsProperty =
		prop in dom &&
		// SVG elements need to go through `setAttribute` because they
		// expect things like SVGAnimatedTransformList instead of strings.
		// @ts-ignore
		dom.ownerSVGElement === undefined;

	const changeSignal = signal(propSignal);
	return {
		_update: (newSignal: Signal, newProps: typeof props) => {
			changeSignal.value = newSignal;
			props = newProps;
		},
		_dispose: effect(function (this: Effect) {
			this._notify = notifyDomUpdates;
			const value = changeSignal.value.value;
			// If Preact just rendered this value, don't render it again:
			if (props[prop] === value) return;
			// Write the value back into the rendered props so that Preact's next
			// diff compares against what is actually in the DOM. The Signal
			// reference itself lives in vnode.__np and is restored into props by
			// the UNMOUNT hook, so this never clobbers it.
			props[prop] = value;
			if (setAsProperty) {
				// @ts-ignore-next-line silly
				dom[prop] = value;
				// Match Preact's attribute handling: data-* and aria-* attributes
				// https://github.com/preactjs/preact/blob/main/src/diff/props.js#L132
			} else if (value != null && (value !== false || prop[4] === "-")) {
				dom.setAttribute(prop, value);
			} else {
				dom.removeAttribute(prop);
			}
		}),
	};
}

/** Unsubscribe from Signals when unmounting components/vnodes */
hook(OptionsTypes.UNMOUNT, (old, vnode: VNode) => {
	if (typeof vnode.type === "string") {
		let dom = vnode.__e as Element | undefined;
		// vnode._dom is undefined during string rendering
		if (dom) {
			const updaters = dom._updaters;
			if (updaters) {
				dom._updaters = undefined;
				for (let prop in updaters) {
					let updater = updaters[prop];
					if (updater) updater._dispose();
				}
			}
		}
		// Restore Signal references into vnode.props so that, if this vnode
		// instance is reused for a remount, the DIFF hook can re-detect the
		// signal-bound props (they were replaced with peeked values during diff).
		let signalProps = vnode.__np;
		if (signalProps) {
			let props = vnode.props;
			for (let prop in signalProps) {
				props[prop] = signalProps[prop];
			}
		}
		vnode.__np = undefined;
	} else {
		let component = vnode.__c;
		if (component) {
			// Preact 11 defers passive (useEffect) cleanups of unmounted components
			// until after paint, so useSignalEffect's effect() stays subscribed for
			// a frame. Flag the owner so queued re-runs become no-ops.
			component._updateFlags |= IS_UNMOUNTED;
			const updater = component._updater;
			if (updater) {
				component._updater = undefined;
				updater._dispose();
			}
			disposeOwned(component);
		}
	}
	old(vnode);
});

// Preact can flush pending hook effects while a component is rendering,
// those effects must not subscribe that component.
hook(OptionsTypes.FLUSH_EFFECTS, old => untracked(old));

/** Mark components that use hook state so we can skip sCU optimization. */
hook(OptionsTypes.HOOK, (old, component, index, type) => {
	if (type < 3)
		(component as AugmentedComponent)._updateFlags |= HAS_HOOK_STATE;
	old(component, index, type);
});

/**
 * Auto-memoize components that use Signals/Computeds.
 * Note: Does _not_ optimize components that use hook/class state.
 */
Component.prototype.shouldComponentUpdate = function (
	this: AugmentedComponent,
	props,
	state
) {
	// Suspended vnodes should always update:
	if (this.__R) return true;

	// @todo: Once preactjs/preact#3671 lands, this could just use `currentUpdater`:
	const updater = this._updater;
	const hasSignals = updater && updater._sources !== undefined;

	// If this is a component using state, rerender
	// @ts-ignore
	for (let i in state) return true;

	if (this.__f || (typeof this.u == "boolean" && this.u === true)) {
		const hasHooksState = this._updateFlags & HAS_HOOK_STATE;
		// if this component used no signals or computeds and no hooks state, update:
		if (!hasSignals && !hasHooksState && !(this._updateFlags & HAS_COMPUTEDS))
			return true;

		// if there is a pending re-render triggered from Signals,
		// or if there is hooks state, update:
		if (this._updateFlags & HAS_PENDING_UPDATE) return true;
	} else {
		// if this component used no signals or computeds, update:
		if (!hasSignals && !(this._updateFlags & HAS_COMPUTEDS)) return true;

		// if there is a pending re-render triggered from Signals,
		// or if there is hooks state, update:
		if (this._updateFlags & (HAS_PENDING_UPDATE | HAS_HOOK_STATE)) return true;
	}

	// if any non-Signal props changed, update:
	for (let i in props) {
		if (i !== "__source" && props[i] !== this.props[i]) return true;
	}
	for (let i in this.props) if (!(i in props)) return true;

	// this is a purely Signal-driven component, don't update:
	return false;
};

export function useSignal<T>(value: T, options?: SignalOptions<T>): Signal<T>;
export function useSignal<T = undefined>(): Signal<T | undefined>;
export function useSignal<T>(value?: T, options?: SignalOptions<T>) {
	return useMemo(
		() => signal<T | undefined>(value, options as SignalOptions),
		[]
	);
}

export function useComputed<T>(compute: () => T, options?: SignalOptions<T>) {
	const $compute = useRef(compute);
	$compute.current = compute;
	(currentComponent as AugmentedComponent)._updateFlags |= HAS_COMPUTEDS;
	return useMemo(() => computed<T>(() => $compute.current(), options), []);
}

export interface UseAsyncComputedOptions<T> extends SignalOptions<
	T | undefined
> {
	/** Rethrow the current error during render. Defaults to true. */
	throwOnError?: boolean;
	/**
	 * Suspend while an externally owned instance has no value. Hook-created
	 * instances cannot suspend on initial mount because hook state is discarded
	 * when the component suspends. Defaults to false.
	 */
	suspend?: boolean;
}

type OwnedAsyncComputedOptions<T> = Omit<
	UseAsyncComputedOptions<T>,
	"suspend"
> & { suspend?: false };

/** Create and own an async computed for the lifetime of this component. */
export function useAsyncComputed<T>(
	compute: AsyncComputedFn<T>,
	options?: OwnedAsyncComputedOptions<T>
): AsyncComputedSignal<T>;
/** Observe a model- or otherwise externally-owned async computed. */
export function useAsyncComputed<T>(
	instance: AsyncComputedSignal<T>,
	options?: UseAsyncComputedOptions<T>
): AsyncComputedSignal<T>;
export function useAsyncComputed<T>(
	source: AsyncComputedFn<T> | AsyncComputedSignal<T>,
	options?: UseAsyncComputedOptions<T>
): AsyncComputedSignal<T> {
	const $compute = useRef(typeof source === "function" ? source : undefined);
	if (typeof source === "function") $compute.current = source;

	// Keep callback work out of render. An abandoned or server render only owns
	// this local activation signal and never subscribes to application state.
	const activation = useMemo(
		() => (typeof source === "function" ? signal(false) : undefined),
		[]
	);
	const idle = useMemo(
		() => (activation ? new Promise<never>(() => {}) : undefined),
		[]
	);
	const owned = useMemo(
		() =>
			activation
				? asyncComputed<T>(
						() =>
							activation.value
								? ($compute.current as AsyncComputedFn<T>)()
								: (idle as Promise<never>),
						options
					)
				: undefined,
		[]
	);
	const instance = (owned || source) as AsyncComputedSignal<T>;
	const owner = currentComponent;
	useLayoutEffect(() => {
		if (!owned || !activation) return;

		const disown = own(owner, owned.dispose);
		activation.value = true;
		// A parked Suspense tree runs this effect again on reveal, so only pause
		// here. The owner disposes the instance.
		return () => {
			activation.value = false;
			disown();
		};
	}, [instance]);

	if (options?.throwOnError !== false && instance.failed.value) {
		const error = instance.error.value;
		throw error === undefined
			? new Error("Async computed failed without an error")
			: error;
	}
	if (
		owned === undefined &&
		options?.suspend &&
		!instance.settled.value &&
		instance.settlement
	) {
		throw instance.settlement;
	}
	return instance;
}

function safeRaf(callback: () => void) {
	const done = () => {
		clearTimeout(timeout);
		cancelAnimationFrame(raf);
		callback();
	};

	const timeout = setTimeout(done, 35);
	const raf = requestAnimationFrame(done);
}

const deferEffects =
	typeof requestAnimationFrame === "undefined" ? setTimeout : safeRaf;

const deferDomUpdates = (cb: any) => {
	queueMicrotask(() => {
		queueMicrotask(cb);
	});
};

function flushEffects() {
	batch(() => {
		let inst: Effect | undefined;
		while ((inst = effectsQueue.shift())) {
			oldNotify.call(inst);
		}
	});
}

function notifyEffects(this: Effect) {
	if (effectsQueue.push(this) === 1) {
		(options.requestAnimationFrame || deferEffects)(flushEffects);
	}
}

function flushDomUpdates() {
	batch(() => {
		let inst: Effect | undefined;
		while ((inst = domQueue.shift())) {
			oldNotify.call(inst);
		}
	});
}

function notifyDomUpdates(this: Effect) {
	if (domQueue.push(this) === 1) {
		(options.requestAnimationFrame || deferDomUpdates)(flushDomUpdates);
	}
}

export function useSignalEffect(
	cb: () => void | (() => void),
	options?: EffectOptions
) {
	const callback = useRef(cb);
	callback.current = cb;
	const owner = currentComponent;

	useEffect(() => {
		return effect(function (this: Effect) {
			this._notify = notifyEffects;
			if (owner && owner._updateFlags & IS_UNMOUNTED) return;
			return callback.current();
		}, options);
	}, []);
}

/** See comment in packages/core/src/index.ts on the same interface for an explanation */
interface InternalModelConstructor<
	TModel,
	TArgs extends any[],
> extends ModelConstructor<TModel, TArgs> {
	(...args: TArgs): Model<TModel>;
}

export function useModel<TModel>(
	factory: ModelConstructor<TModel, []> | (() => Model<TModel>)
): Model<TModel> {
	type InternalFactory =
		| InternalModelConstructor<TModel, []>
		| (() => Model<TModel>);

	const inst = useMemo(() => (factory as InternalFactory)(), []);
	const owner = currentComponent;
	useEffect(() => own(owner, inst[Symbol.dispose]), [inst]);
	return inst;
}

/**
 * @todo Determine which Reactive implementation we'll be using.
 * @internal
 */
// export function useReactive<T extends object>(value: T): Reactive<T> {
// 	return useMemo(() => reactive<T>(value), []);
// }

/**
 * @internal
 * Update a Reactive's using the properties of an object or other Reactive.
 * Also works for Signals.
 * @example
 *   // Update a Reactive with Object.assign()-like syntax:
 *   const r = reactive({ name: "Alice" });
 *   update(r, { name: "Bob" });
 *   update(r, { age: 42 }); // property 'age' does not exist in type '{ name?: string }'
 *   update(r, 2); // '2' has no properties in common with '{ name?: string }'
 *   console.log(r.name.value); // "Bob"
 *
 * @example
 *   // Update a Reactive with the properties of another Reactive:
 *   const A = reactive({ name: "Alice" });
 *   const B = reactive({ name: "Bob", age: 42 });
 *   update(A, B);
 *   console.log(`${A.name} is ${A.age}`); // "Bob is 42"
 *
 * @example
 *   // Update a signal with assign()-like syntax:
 *   const s = signal(42);
 *   update(s, "hi"); // Argument type 'string' not assignable to type 'number'
 *   update(s, {}); // Argument type '{}' not assignable to type 'number'
 *   update(s, 43);
 *   console.log(s.value); // 43
 *
 * @param obj The Reactive or Signal to be updated
 * @param update The value, Signal, object or Reactive to update `obj` to match
 * @param overwrite If `true`, any properties `obj` missing from `update` are set to `undefined`
 */
/*
export function update<T extends SignalOrReactive>(
	obj: T,
	update: Partial<Unwrap<T>>,
	overwrite = false
) {
	if (obj instanceof Signal) {
		obj.value = peekValue(update);
	} else {
		for (let i in update) {
			if (i in obj) {
				obj[i].value = peekValue(update[i]);
			} else {
				let sig = signal(peekValue(update[i]));
				sig[KEY] = i;
				obj[i] = sig;
			}
		}
		if (overwrite) {
			for (let i in obj) {
				if (!(i in update)) {
					obj[i].value = undefined;
				}
			}
		}
	}
}
*/
