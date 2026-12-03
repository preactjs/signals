import { Component } from "preact";
import { Signal } from "@preact/signals-core";
import type { SignalsDevToolsAPI } from "../../debug/src/devtools";

export interface Effect {
	_debugCallback?: () => void;
	_sources: object | undefined;
	_start(): () => void;
	_notify: () => void;
	_callback(): void;
	_dispose(): void;
}

export interface PropertyUpdater {
	_update: (newSignal: Signal, newProps: Record<string, any>) => void;
	_dispose: () => void;
}

export interface AugmentedElement extends HTMLElement {
	_updaters?: Record<string, PropertyUpdater | undefined> | null;
}

export interface AugmentedComponent extends Component<any, any> {
	// onResolve --> Preact indicator for suspended subtrees
	__R?: boolean;
	//  hasScuFromHooks
	// Preact 10.12 - Preact 10.25
	u?: boolean;
	// Preact 10.26 and onwards
	__f?: boolean;
	__v: VNode;
	/** Hook state */
	__H?: object;
	_updater?: Effect;
	_updateFlags: number;
	/** Disposers for what this component's hooks own */
	_owned?: Array<() => void>;
}

export interface VNode<P = any> extends preact.VNode<P> {
	/** The component instance for this VNode */
	__c: AugmentedComponent;
	/** The parent VNode */
	__?: VNode;
	/** The DOM node for this VNode */
	__e?: Element | Text;
	/** Props that had Signal values before diffing (used after diffing to subscribe) */
	__np?: Record<string, any> | null;
}

export const enum OptionsTypes {
	HOOK = "__h",
	DIFF = "__b",
	DIFFED = "diffed",
	RENDER = "__r",
	CATCH_ERROR = "__e",
	UNMOUNT = "unmount",
	FLUSH_EFFECTS = "__k",
}

export interface OptionsType {
	[OptionsTypes.HOOK](component: Component, index: number, type: number): void;
	[OptionsTypes.DIFF](vnode: VNode): void;
	[OptionsTypes.DIFFED](vnode: VNode): void;
	[OptionsTypes.RENDER](vnode: VNode): void;
	[OptionsTypes.CATCH_ERROR](error: any, vnode: VNode, oldVNode: VNode): void;
	[OptionsTypes.UNMOUNT](vnode: VNode): void;
	[OptionsTypes.FLUSH_EFFECTS](): void;
}

export type HookFn<T extends keyof OptionsType> = (
	old: OptionsType[T],
	...a: Parameters<OptionsType[T]>
) => ReturnType<OptionsType[T]>;

declare global {
	interface Window {
		__PREACT_SIGNALS_DEVTOOLS__: SignalsDevToolsAPI;
	}
}
