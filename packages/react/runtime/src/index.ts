import {
	signal,
	computed,
	effect,
	asyncComputed,
	type AsyncComputedFn,
	type AsyncComputedSignal,
	Signal,
	ReadonlySignal,
	SignalOptions,
	EffectOptions,
	type Model,
	type ModelConstructor,
} from "@preact/signals-core";
import {
	useState,
	useRef,
	useMemo,
	useEffect,
	useLayoutEffect,
	version as reactVersion,
} from "react";
import { useSyncExternalStore } from "use-sync-external-store/shim/index.js";
import type { SignalsDevToolsAPI } from "../../../debug/src/devtools";

const [major] = reactVersion.split(".").map(Number);
const Empty = [] as const;
// V19 https://github.com/facebook/react/blob/346c7d4c43a0717302d446da9e7423a8e28d8996/packages/shared/ReactSymbols.js#L15
// V18 https://github.com/facebook/react/blob/346c7d4c43a0717302d446da9e7423a8e28d8996/packages/shared/ReactSymbols.js#L15
const ReactElemType = Symbol.for(
	major >= 19 ? "react.transitional.element" : "react.element"
);

const DEVTOOLS_ENABLED =
	typeof window !== "undefined" && !!window.__PREACT_SIGNALS_DEVTOOLS__;

export function wrapJsx<T>(jsx: T): T {
	if (typeof jsx !== "function") return jsx;

	return function (type: any, props: any, ...rest: any[]) {
		if (typeof type === "string" && props) {
			for (let i in props) {
				let v = props[i];
				if (i !== "children" && v instanceof Signal) {
					props[i] = v.value;
				}
			}
		}

		return jsx.call(jsx, type, props, ...rest);
	} as any as T;
}

const symDispose: unique symbol =
	(Symbol as any).dispose || Symbol.for("Symbol.dispose");

type SourceNode = Parameters<Signal["_subscribe"]>[0];

interface Effect {
	_sources: SourceNode | undefined;
	_flags: number;
	_debugCallback?: () => void;
	_start(): () => void;
	_callback(): void;
	_dispose(): void;
}

/**
 * Mirrors `TRACKING` in `@preact/signals-core`. When an effect is evaluated
 * with this flag cleared, its dependencies are recorded in `_sources` but are
 * not subscribed to.
 */
const TRACKING = 1 << 5;

/**
 * Use this flag to represent a bare `useSignals` call that doesn't manually
 * close its effect store and relies on auto-closing when the next useSignals is
 * called or after a microtask
 */
const UNMANAGED = 0;
/**
 * Use this flag to represent a `useSignals` call that is manually closed by a
 * try/finally block in a component's render method. This is the default usage
 * that the react-transform plugin uses.
 */
const MANAGED_COMPONENT = 1;
/**
 * Use this flag to represent a `useSignals` call that is manually closed by a
 * try/finally block in a hook body. This is the default usage that the
 * react-transform plugin uses.
 */
const MANAGED_HOOK = 2;

/**
 * An enum defining how this store is used. See the documentation for each enum
 * member for more details.
 * @see {@link UNMANAGED}
 * @see {@link MANAGED_COMPONENT}
 * @see {@link MANAGED_HOOK}
 */
type EffectStoreUsage =
	| typeof UNMANAGED
	| typeof MANAGED_COMPONENT
	| typeof MANAGED_HOOK;

export interface EffectStore {
	/**
	 * An enum defining how this hook is used and whether it is invoked in a
	 * component's body or hook body. See the comment on `EffectStoreUsage` for
	 * more details.
	 */
	readonly _usage: EffectStoreUsage;
	/** The committed effect: subscribed to the signals used by the last commit */
	readonly effect: Effect;
	subscribe(onStoreChange: () => void): () => void;
	getSnapshot(): number;
	/** startEffect - begin tracking signals used in this component */
	_start(): void;
	/** finishEffect - stop tracking the signals used in this component */
	f(): void;
	/** commit - subscribe to the signals used by the last committed render */
	_commit(): void;
	[symDispose](): void;
}

let currentStore: EffectStore | undefined;

function startComponentEffect(
	prevStore: EffectStore | undefined,
	nextStore: EffectStore,
	renderEffect: Effect
) {
	const endEffect = renderEffect._start();
	currentStore = nextStore;

	return finishComponentEffect.bind(nextStore, prevStore, endEffect);
}

function finishComponentEffect(
	this: EffectStore,
	prevStore: EffectStore | undefined,
	endEffect: () => void
) {
	try {
		endEffect();
	} finally {
		currentStore = prevStore;
	}
}

function createRenderEffect(
	componentName: string | undefined,
	onSignalChange: () => void
): Effect {
	let instance!: Effect;
	effect(
		function (this: Effect) {
			instance = this;
		},
		{ name: componentName || "Component" }
	);
	instance._flags &= ~TRACKING;
	instance._callback = onSignalChange;
	return instance;
}

function unsubscribeSources(target: Effect) {
	for (
		let node = target._sources;
		node !== undefined;
		node = node._nextSource
	) {
		node._source._unsubscribe(node);
	}
}

/**
 * A redux-like store whose store value is a positive 32bit integer (a
 * 'version').
 *
 * React subscribes to this store and gets a snapshot of the current 'version',
 * whenever the 'version' changes, we tell React it's time to update the
 * component (call 'onStoreChange').
 *
 * How we achieve this is by creating a binding with an 'effect', when the
 * `effect._callback' is called, we update our store version and tell React to
 * re-render the component ([1] We don't really care when/how React does it).
 *
 * [1]
 * @see https://react.dev/reference/react/useSyncExternalStore
 * @see
 * https://github.com/reactjs/rfcs/blob/main/text/0214-use-sync-external-store.md
 *
 * @param _usage An enum defining how this hook is used and whether it is
 * invoked in a component's body or hook body. See the comment on
 * `EffectStoreUsage` for more details.
 */
function createEffectStore(
	_usage: EffectStoreUsage,
	componentName?: string
): EffectStore {
	let endEffect: (() => void) | undefined;
	let version = 0;
	let onChangeNotifyReact: (() => void) | undefined;
	// Whether `renderEffect` holds dependencies of a render that hasn't been
	// committed yet.
	let hasPendingRender = false;

	const onSignalChange = function () {
		version = (version + 1) | 0;
		if (DEVTOOLS_ENABLED) {
			committedEffect._debugCallback?.call(committedEffect);
		}
		if (onChangeNotifyReact) onChangeNotifyReact();
	};

	// Like React's current/alternate fibers, we keep two effects per store:
	//
	// - `renderEffect` records the signals read during render. Its TRACKING flag
	//   is cleared, so recording a dependency never subscribes to it. A render
	//   that React discards (e.g. suspending during mount, an interrupted
	//   transition) therefore leaves nothing behind to clean up.
	// - `committedEffect` is subscribed to the signals read by the last
	//   committed render. `_commit` swaps the two after a commit.
	let renderEffect = createRenderEffect(componentName, onSignalChange);
	let committedEffect = createRenderEffect(componentName, onSignalChange);

	const store: EffectStore = {
		_usage,
		get effect() {
			return committedEffect;
		},
		subscribe(onStoreChange) {
			onChangeNotifyReact = onStoreChange;

			return function () {
				/**
				 * Rotate to next version when unsubscribing to ensure that components are re-run
				 * when subscribing again.
				 *
				 * In StrictMode, 'memo'-ed components seem to keep a stale snapshot version, so
				 * don't re-run after subscribing again if the version is the same as last time.
				 *
				 * Because we unsubscribe from the effect, the version may not change. We simply
				 * set a new initial version in case of stale snapshots here.
				 */
				version = (version + 1) | 0;
				onChangeNotifyReact = undefined;
				committedEffect._dispose();
				// Never subscribed, but disposing drops its dependency list and lets
				// devtools know it's gone. It's restarted if the component re-renders.
				renderEffect._dispose();
			};
		},
		_commit() {
			// Skip if nothing was rendered since the last commit (e.g. StrictMode
			// re-running effects) or if the render effect is still open (unmanaged
			// usage that hasn't been closed yet).
			if (!hasPendingRender || endEffect !== undefined) return;
			hasPendingRender = false;

			const prevEffect = committedEffect;
			committedEffect = renderEffect;
			renderEffect = prevEffect;

			let changed = false;
			try {
				// Subscribe to the new dependencies before unsubscribing from the old
				// ones, so signals used by both renders don't go through an
				// unwatched -> watched cycle.
				for (
					let node = committedEffect._sources;
					node !== undefined;
					node = node._nextSource
				) {
					const source = node._source;
					source._subscribe(node);
					// A signal may have changed between render and commit, while nothing
					// was subscribed to it. Mirrors `needsToRecompute` in core.
					if (
						source._version !== node._version ||
						!source._refresh() ||
						source._version !== node._version
					) {
						changed = true;
					}
				}
			} finally {
				unsubscribeSources(prevEffect);
			}
			if (changed) onSignalChange();
		},
		getSnapshot() {
			return version;
		},
		_start() {
			// In general, we want to support two kinds of usages of useSignals:
			//
			// A) Managed: calling useSignals in a component or hook body wrapped in a
			//    try/finally (like what the react-transform plugin does)
			//
			// B) Unmanaged: Calling useSignals directly without wrapping in a
			//    try/finally
			//
			// For managed, we finish the effect in the finally block of the component
			// or hook body. For unmanaged, we finish the effect in the next
			// useSignals call or after a microtask.
			//
			// There are different tradeoffs which each approach. With managed, using
			// a try/finally ensures that only signals used in the component or hook
			// body are tracked. However, signals accessed in render props are missed
			// because the render prop is invoked in another component that may or may
			// not realize it is rendering signals accessed in the render prop it is
			// given.
			//
			// The other approach is "unmanaged": to call useSignals directly without
			// wrapping in a try/finally. This approach is easier to manually write in
			// situations where a build step isn't available but does open up the
			// possibility of catching signals accessed in other code before the
			// effect is closed (e.g. in a layout effect). Most situations where this
			// could happen are generally consider bad patterns or bugs. For example,
			// using a signal in a component and not having a call to `useSignals`
			// would be an bug. Or using a signal in `useLayoutEffect` is generally
			// not recommended since that layout effect won't update when the signals'
			// value change.
			//
			// To support both approaches, we need to track how each invocation of
			// useSignals is used, so we can properly transition between different
			// kinds of usages.
			//
			// The following table shows the different scenarios and how we should
			// handle them.
			//
			// Key:
			// 0 = UNMANAGED
			// 1 = MANAGED_COMPONENT
			// 2 = MANAGED_HOOK
			//
			// Pattern:
			// prev store usage -> this store usage: action to take
			//
			// - 0 -> 0: finish previous effect (unknown to unknown)
			//
			//   We don't know how the previous effect was used, so we need to finish
			//   it before starting the next effect.
			//
			// - 0 -> 1: finish previous effect
			//
			//   Assume previous invocation was another component or hook from another
			//   component. Nested component renders (renderToStaticMarkup within a
			//   component's render) won't be supported with bare useSignals calls.
			//
			// - 0 -> 2: capture & restore
			//
			//   Previous invocation could be a component or a hook. Either way,
			//   restore it after our invocation so that it can continue to capture
			//   any signals after we exit.
			//
			// - 1 -> 0: Do nothing. Signals already captured by current effect store
			// - 1 -> 1: capture & restore (e.g. component calls renderToStaticMarkup)
			// - 1 -> 2: capture & restore (e.g. hook)
			//
			// - 2 -> 0: Do nothing. Signals already captured by current effect store
			// - 2 -> 1: capture & restore (e.g. hook calls renderToStaticMarkup)
			// - 2 -> 2: capture & restore (e.g. nested hook calls)

			if (currentStore == undefined) {
				endEffect = startComponentEffect(undefined, this, renderEffect);
				hasPendingRender = true;
				return;
			}

			const prevUsage = currentStore._usage;
			const thisUsage = this._usage;

			if (
				(prevUsage == UNMANAGED && thisUsage == UNMANAGED) || // 0 -> 0
				(prevUsage == UNMANAGED && thisUsage == MANAGED_COMPONENT) // 0 -> 1
			) {
				// finish previous effect
				currentStore.f();
				endEffect = startComponentEffect(undefined, this, renderEffect);
				hasPendingRender = true;
			} else if (
				(prevUsage == MANAGED_COMPONENT && thisUsage == UNMANAGED) || // 1 -> 0
				(prevUsage == MANAGED_HOOK && thisUsage == UNMANAGED) // 2 -> 0
			) {
				// Do nothing since it'll be captured by current effect store
			} else {
				// nested scenarios, so capture and restore the previous effect store
				endEffect = startComponentEffect(currentStore, this, renderEffect);
				hasPendingRender = true;
			}
		},
		f() {
			const end = endEffect;
			endEffect = undefined;
			end?.();
		},
		[symDispose]() {
			this.f();
		},
	};

	return store;
}

const noop = () => {};

function createEmptyEffectStore(): EffectStore {
	return {
		_usage: UNMANAGED,
		effect: {
			_sources: undefined,
			_flags: 0,
			_callback() {},
			_start() {
				return /* endEffect */ noop;
			},
			_dispose() {},
		},
		subscribe() {
			return /* unsubscribe */ noop;
		},
		getSnapshot() {
			return 0;
		},
		_start() {},
		f() {},
		_commit() {},
		[symDispose]() {},
	};
}

const emptyEffectStore = createEmptyEffectStore();

const _queueMicroTask = Promise.prototype.then.bind(Promise.resolve());

let finalCleanup: Promise<void> | undefined;
export function ensureFinalCleanup() {
	if (!finalCleanup) {
		finalCleanup = _queueMicroTask(cleanupTrailingStore);
	}
}
function cleanupTrailingStore() {
	finalCleanup = undefined;
	currentStore?.f();
}

const useIsomorphicLayoutEffect =
	typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Custom hook to create the effect to track signals used during render and
 * subscribe to changes to rerender the component when the signals change.
 */
export function _useSignalsImplementation(
	_usage: EffectStoreUsage = UNMANAGED,
	componentName?: string
): EffectStore {
	ensureFinalCleanup();

	const storeRef = useRef<EffectStore>();
	if (storeRef.current == null) {
		if (typeof window === "undefined") {
			storeRef.current = emptyEffectStore;
		} else {
			storeRef.current = createEffectStore(_usage, componentName);
		}
	}

	const store = storeRef.current;
	useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
	store._start();
	// note: _usage is a constant here, so conditional is okay
	if (_usage === UNMANAGED) useIsomorphicLayoutEffect(cleanupTrailingStore);

	// Subscribe to the signals used by this render once React commits it. Must
	// come after `cleanupTrailingStore` so an unmanaged effect is closed first.
	useIsomorphicLayoutEffect(() => {
		store._commit();
	});

	return store;
}

/**
 * A wrapper component that renders a Signal's value directly as a Text node or JSX.
 */
function SignalValue({ data }: { data: Signal }) {
	const store = _useSignalsImplementation(1);
	try {
		return data.value;
	} finally {
		store.f();
	}
}

// Decorate Signals so React renders them as <SignalValue> components.
Object.defineProperties(Signal.prototype, {
	$$typeof: { configurable: true, value: ReactElemType },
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
	ref: { configurable: true, value: null },
});

export function useSignals(
	usage?: EffectStoreUsage,
	componentName?: string
): EffectStore {
	return _useSignalsImplementation(usage, componentName);
}

export function useSignal<T>(value: T, options?: SignalOptions<T>): Signal<T>;
export function useSignal<T = undefined>(): Signal<T | undefined>;
export function useSignal<T>(value?: T, options?: SignalOptions<T>) {
	return useMemo(
		() => signal<T | undefined>(value, options as SignalOptions),
		Empty
	);
}

export function useComputed<T>(
	compute: () => T,
	options?: SignalOptions<T>
): ReadonlySignal<T> {
	const $compute = useRef(compute);
	$compute.current = compute;
	return useMemo(() => computed<T>(() => $compute.current(), options), Empty);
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
		Empty
	);
	const idle = useMemo(
		() => (activation ? new Promise<never>(() => {}) : undefined),
		Empty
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
		Empty
	);
	const instance = (owned || source) as AsyncComputedSignal<T>;
	useEffect(() => {
		if (!owned || !activation) return;

		activation.value = true;
		return () => {
			activation.value = false;
			// Strict effects can clean up and restart the same hook state. Defer
			// final disposal so a same-turn restart can reactivate it.
			queueMicrotask(() => {
				if (!activation.peek()) instance.dispose();
			});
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

export function useSignalEffect(
	cb: () => void | (() => void),
	options?: EffectOptions
) {
	const callback = useRef(cb);
	callback.current = cb;

	useEffect(() => {
		return effect(function (this: Effect) {
			return callback.current();
		}, options);
	}, Empty);
}

declare global {
	interface Window {
		__PREACT_SIGNALS_DEVTOOLS__: SignalsDevToolsAPI;
	}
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

	const [inst] = useState(() => (factory as InternalFactory)());
	useEffect(() => inst[Symbol.dispose], [inst]);
	return inst;
}
