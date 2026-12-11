/**
 * Oracle for the reactive graph: `signal`, `computed`, `effect` and `batch`.
 *
 * Each history builds a small graph and runs writes, batches, reads and
 * effect creation or disposal over it: once through the real code, and once
 * through a model that keeps only the plain signals' values and recomputes
 * everything else from them. The laws are in the `oracleProperty` calls at
 * the end of this file.
 *
 * Not covered: effects that write signals, throw or nest, computeds that
 * throw or form cycles, `untracked`, `action`, `createModel`, `asyncComputed`.
 */
import fc from "fast-check";
import {
	differs,
	oracleProperty,
	pass,
	violation,
	type Observation,
	type Verdict,
} from "@tanstack/oracles";
import {
	batch,
	computed,
	effect,
	signal,
	type ReadonlySignal,
	type Signal,
} from "../src/index";

// Nodes are numbered: plain signals first, then computeds, which only refer
// to earlier nodes. `resolve` folds raw indexes into range, so every generated
// history is legal.

type ComputedOp = "add" | "parity" | "pick" | "copy" | "gate" | "swap";
type EffectOp =
	| "read"
	| "add"
	| "pick"
	| "peekAdd"
	| "gate"
	| "swap"
	| "peekGate";
type ReadVia = "value" | "peek" | "valueOf" | "toJSON" | "toString";
type ActionKind = "set" | "batch" | "toggle" | ReadVia;

interface ComputedSpec {
	op: ComputedOp;
	a: number;
	b: number;
	c: number;
}

interface EffectSpec {
	op: EffectOp;
	a: number;
	b: number;
	c: number;
	/** Use `node.subscribe(fn)` instead of `effect(fn)`; only for `read`. */
	subscribe: boolean;
	/** Created before the first action. */
	mounted: boolean;
}

interface WriteSpec {
	source: number;
	value: number;
	/** A node to read right after this write, inside the batch; -1 for none. */
	read: number;
	peek: boolean;
}

interface ActionSpec {
	kind: ActionKind;
	target: number;
	value: number;
	nested: boolean;
	writes: Array<WriteSpec>;
}

interface History {
	/** Whether nodes are created with `watched` / `unwatched` callbacks. */
	callbacks: boolean;
	sources: Array<number>;
	computeds: Array<ComputedSpec>;
	effects: Array<EffectSpec>;
	actions: Array<ActionSpec>;
}

type Action =
	| { kind: "set"; source: number; value: number }
	| { kind: "read"; node: number; via: ReadVia }
	| { kind: "toggle"; effect: number }
	| {
			kind: "batch";
			nested: boolean;
			inner: Array<WriteSpec>;
			outer: Array<WriteSpec>;
	  };

interface Plan {
	callbacks: boolean;
	sources: Array<number>;
	computeds: Array<ComputedSpec>;
	effects: Array<EffectSpec>;
	actions: Array<Action>;
}

const MAX_ACTIONS = 10;
const index = fc.nat({ max: 7 });
const value = fc.integer({ min: 0, max: 3 });

const historyArbitrary: fc.Arbitrary<History> = fc.record({
	callbacks: fc.boolean(),
	sources: fc.array(value, { minLength: 1, maxLength: 3 }),
	computeds: fc.array(
		fc.record({
			op: fc.constantFrom<ComputedOp>(
				"add",
				"parity",
				"pick",
				"copy",
				"gate",
				"swap"
			),
			a: index,
			b: index,
			c: index,
		}),
		{ maxLength: 5 }
	),
	effects: fc.array(
		fc.record({
			op: fc.constantFrom<EffectOp>(
				"read",
				"add",
				"pick",
				"peekAdd",
				"gate",
				"swap",
				"peekGate"
			),
			a: index,
			b: index,
			c: index,
			subscribe: fc.boolean(),
			mounted: fc.boolean(),
		}),
		{ maxLength: 3 }
	),
	actions: fc.array(
		fc.record({
			kind: fc.constantFrom<ActionKind>(
				"set",
				"batch",
				"toggle",
				"value",
				"peek",
				"valueOf",
				"toJSON",
				"toString"
			),
			target: index,
			value,
			nested: fc.boolean(),
			writes: fc.array(
				fc.record({
					source: index,
					value,
					read: fc.integer({ min: -1, max: 7 }),
					peek: fc.boolean(),
				}),
				{ maxLength: 4 }
			),
		}),
		{ maxLength: MAX_ACTIONS }
	),
});

/** Folds raw indexes into range and appends a read of every node. */
function resolve(history: History): Plan {
	const sourceCount = history.sources.length;
	const computeds = history.computeds.map((spec, i) => ({
		op: spec.op,
		a: spec.a % (sourceCount + i),
		b: spec.b % (sourceCount + i),
		c: spec.c % (sourceCount + i),
	}));
	const nodeCount = sourceCount + computeds.length;
	const effects = history.effects.map(spec => ({
		op: spec.op,
		a: spec.a % nodeCount,
		b: spec.b % nodeCount,
		c: spec.c % nodeCount,
		subscribe: spec.subscribe && spec.op === "read",
		mounted: spec.mounted,
	}));
	const actions = history.actions.map((spec): Action => {
		switch (spec.kind) {
			case "set":
				return {
					kind: "set",
					source: spec.target % sourceCount,
					value: spec.value,
				};
			case "toggle":
				return effects.length > 0
					? { kind: "toggle", effect: spec.target % effects.length }
					: { kind: "read", node: spec.target % nodeCount, via: "value" };
			case "batch": {
				const writes = spec.writes.map(write => ({
					source: write.source % sourceCount,
					value: write.value,
					read: write.read < 0 ? -1 : write.read % nodeCount,
					peek: write.peek,
				}));
				const split = spec.nested ? Math.ceil(writes.length / 2) : 0;
				return {
					kind: "batch",
					nested: spec.nested,
					inner: writes.slice(0, split),
					outer: writes.slice(split),
				};
			}
			default:
				return {
					kind: "read",
					node: spec.target % nodeCount,
					via: spec.kind,
				};
		}
	});
	for (let node = 0; node < nodeCount; node++) {
		actions.push({ kind: "read", node, via: "value" });
	}
	return {
		callbacks: history.callbacks,
		sources: history.sources.slice(),
		computeds,
		effects,
		actions,
	};
}

// A phase is one observed step: an effect created or disposed, a read, a
// write inside a batch, the end of an inner batch, or a commit.

type PhaseKind =
	| "mount"
	| "dispose"
	| "read"
	| "write"
	| "inner-end"
	| "commit";

interface EffectEvent {
	effect: number;
	type: "run" | "cleanup";
	value: number;
}

interface WatchEvent {
	node: number;
	type: "watched" | "unwatched";
}

interface ObservedPhase {
	kind: PhaseKind;
	/** The value a read returned, or the value `batch(fn)` returned. */
	read?: number | string;
	events: Array<EffectEvent>;
	evaluated: Array<number>;
	watch: Array<WatchEvent>;
}

interface EffectExpectation {
	effect: number;
	/** The exact events this phase owes the effect. */
	owed: Array<EffectEvent>;
	/**
	 * Nothing the effect last read has changed. `spurious` is the single extra
	 * run that only the law "no run without a change" rejects.
	 */
	idle: boolean;
	spurious: Array<EffectEvent>;
}

interface ExpectedPhase {
	kind: PhaseKind;
	read?: number | string;
	effects: Array<EffectExpectation>;
	/** Plain signals whose value changed at the start of this phase. */
	changed: Array<number>;
	/** Computeds that something reads in this phase. */
	demanded: Array<number>;
	/** For each demanded computed, the nodes it reads right now and its value. */
	depsOf: Record<string, Array<number>>;
	valueOf: Record<string, number>;
	/** Every node an effect depends on after this phase. */
	watched: Array<number>;
	/** Nodes that may lose every reader and gain one again within this phase. */
	churn: Array<number>;
}

/** Who holds each node: effects as negative ids, watched computeds as nodes. */
interface Holders {
	watched: Array<number>;
	readers: Map<number, Array<number>>;
	deps: Array<Array<number>>;
}

interface Expected {
	phases: Array<ExpectedPhase>;
	reached: Array<string>;
}

function unique(nodes: Array<number>): Array<number> {
	return nodes.filter((node, i) => nodes.indexOf(node) === i);
}

function sameNumbers(a: Array<number>, b: Array<number>): boolean {
	return a.length === b.length && a.every((item, i) => item === b[i]);
}

interface MountedEffect {
	deps: Array<number>;
	seen: Array<number>;
	value: number;
}

/** What a computed read, and the values it saw, when it was last up to date. */
interface LastRead {
	deps: Array<number>;
	seen: Array<number>;
}

function model(plan: Plan): Expected {
	const sourceCount = plan.sources.length;
	const src = plan.sources.slice();
	const phases: Array<ExpectedPhase> = [];
	const reached = new Set<string>();
	const mounted = new Map<number, MountedEffect>();
	const lastRead: Array<LastRead | undefined> = plan.computeds.map(
		() => undefined
	);

	const valueOf = (node: number): number => {
		if (node < sourceCount) return src[node];
		const spec = plan.computeds[node - sourceCount];
		switch (spec.op) {
			case "add":
				return valueOf(spec.a) + valueOf(spec.b);
			case "parity":
				return valueOf(spec.a) % 2;
			case "copy":
				return valueOf(spec.a);
			case "pick":
				return valueOf(spec.c) % 2 === 1 ? valueOf(spec.a) : valueOf(spec.b);
			case "gate":
				return valueOf(spec.c) % 2 === 1
					? valueOf(spec.a) + valueOf(spec.b)
					: 0;
			case "swap":
				return valueOf(spec.a) + valueOf(spec.b);
		}
	};
	// The nodes a callback reads, in order, given the current values.
	const branchReads = (spec: ComputedSpec | EffectSpec): Array<number> => {
		switch (spec.op) {
			case "read":
			case "parity":
			case "copy":
				return [spec.a];
			case "add":
			case "peekAdd":
				return unique([spec.a, spec.b]);
			case "pick":
				return unique([spec.c, valueOf(spec.c) % 2 === 1 ? spec.a : spec.b]);
			case "gate":
				return valueOf(spec.c) % 2 === 1
					? unique([spec.c, spec.a, spec.b])
					: [spec.c];
			case "swap":
				return valueOf(spec.c) % 2 === 1
					? unique([spec.c, spec.a, spec.b])
					: unique([spec.c, spec.b, spec.a]);
			case "peekGate":
				return valueOf(spec.c) % 2 === 1 ? unique([spec.c, spec.a]) : [spec.c];
		}
	};
	const depsOfComputed = (node: number) =>
		branchReads(plan.computeds[node - sourceCount]);
	const effectValue = (spec: EffectSpec): number => {
		switch (spec.op) {
			case "read":
				return valueOf(spec.a);
			case "add":
			case "peekAdd":
				return valueOf(spec.a) + valueOf(spec.b);
			case "pick":
				return valueOf(spec.c) % 2 === 1 ? valueOf(spec.a) : valueOf(spec.b);
			case "gate":
				return valueOf(spec.c) % 2 === 1
					? valueOf(spec.a) + valueOf(spec.b)
					: 0;
			case "swap":
				return valueOf(spec.a) + valueOf(spec.b);
			case "peekGate":
				return valueOf(spec.c) % 2 === 1 ? valueOf(spec.a) : 0;
		}
	};
	const effectReads = branchReads;
	// `peek()` reads without depending.
	const effectDeps = (spec: EffectSpec): Array<number> => {
		switch (spec.op) {
			case "peekAdd":
				return [spec.a];
			case "peekGate":
				return valueOf(spec.c) % 2 === 1 ? [spec.a] : [];
			default:
				return branchReads(spec);
		}
	};

	const reach = (
		roots: Array<number>,
		depsOf: (node: number) => Array<number>
	): Array<number> => {
		const seen = new Set<number>();
		const visit = (node: number) => {
			if (seen.has(node)) return;
			seen.add(node);
			if (node >= sourceCount) depsOf(node).forEach(visit);
		};
		roots.forEach(visit);
		return [...seen].sort((a, b) => a - b);
	};
	const reachNow = (roots: Array<number>) => reach(roots, depsOfComputed);
	const reachKnown = (roots: Array<number>) =>
		reach(roots, node => lastRead[node - sourceCount]?.deps ?? []);
	const sourcesIn = (nodes: Array<number>) =>
		nodes.filter(node => node < sourceCount);
	const mountedDeps = () => [...mounted.values()].flatMap(entry => entry.deps);

	// A reader re-checks what it read last time, in order, and runs again from
	// the first changed node. Computeds it only read after that node are not
	// demanded (test: "should not recompute dependencies out of order").
	let demanded = new Set<number>();
	const lookAgain = (deps: Array<number>, seen: Array<number>): boolean => {
		for (let i = 0; i < deps.length; i++) {
			demand(deps[i]);
			if (valueOf(deps[i]) !== seen[i]) return true;
		}
		return false;
	};
	const demand = (node: number) => {
		if (node < sourceCount || demanded.has(node)) return;
		demanded.add(node);
		const last = lastRead[node - sourceCount];
		const now = depsOfComputed(node);
		if (last === undefined || lookAgain(last.deps, last.seen)) {
			now.forEach(demand);
		}
		if (last !== undefined && !sameNumbers(last.deps, now)) {
			reached.add("switch");
		}
		lastRead[node - sourceCount] = { deps: now, seen: now.map(valueOf) };
	};

	const holders = (): Holders => {
		const watched = reachKnown(mountedDeps());
		const readers = new Map<number, Array<number>>();
		const hold = (node: number, reader: number) =>
			readers.set(node, [...(readers.get(node) ?? []), reader]);
		for (const [index, entry] of mounted) {
			entry.deps.forEach(node => hold(node, -1 - index));
		}
		for (const node of watched) {
			lastRead[node - sourceCount]?.deps.forEach(dep => hold(dep, node));
		}
		return {
			watched,
			readers,
			deps: lastRead.map(entry => entry?.deps ?? []),
		};
	};
	// A reader keeps a node it still reads, so a node can only fire an extra
	// `unwatched`/`watched` pair when every reader it had let go of it, or
	// when a computed that was itself picked up held it for a moment.
	const churn = (was: Holders, now: Holders): Array<number> => {
		const computedNodes = plan.computeds.map((_, i) => sourceCount + i);
		const held = (node: number) => was.watched.includes(node);
		const read = (state: Holders, reader: number, node: number) =>
			state.deps[reader - sourceCount].includes(node);
		const holds = (state: Holders, reader: number, node: number) =>
			(state.readers.get(node) ?? []).includes(reader);
		const released = (node: number): boolean =>
			(was.readers.get(node) ?? []).every(
				reader => !holds(now, reader, node) || (reader >= 0 && released(reader))
			);
		const taken = (node: number): boolean =>
			(!held(node) || released(node)) &&
			([...(now.readers.get(node) ?? [])].some(
				reader => !holds(was, reader, node)
			) ||
				computedNodes.some(
					reader =>
						(read(now, reader, node) &&
							!read(was, reader, node) &&
							held(reader)) ||
						((read(was, reader, node) || read(now, reader, node)) &&
							taken(reader))
				));
		return [...src.keys(), ...computedNodes].filter(node =>
			held(node) && now.watched.includes(node) ? released(node) : taken(node)
		);
	};

	let before = holders();
	const push = (
		kind: PhaseKind,
		parts: {
			read?: number | string;
			effects?: Array<EffectExpectation>;
			changed?: Array<number>;
		}
	) => {
		const depsOf: Record<string, Array<number>> = {};
		const values: Record<string, number> = {};
		for (const node of demanded) {
			depsOf[String(node)] = depsOfComputed(node);
			values[String(node)] = valueOf(node);
		}
		const now = holders();
		const phase: ExpectedPhase = {
			kind,
			effects: parts.effects ?? [],
			changed: parts.changed ?? [],
			demanded: [...demanded].sort((a, b) => a - b),
			depsOf,
			valueOf: values,
			watched: now.watched,
			churn: churn(before, now),
		};
		if (parts.read !== undefined) phase.read = parts.read;
		phases.push(phase);
		demanded = new Set();
		before = now;
	};

	const run = (index: number, value: number): EffectEvent => ({
		effect: index,
		type: "run",
		value,
	});
	const cleanup = (index: number, value: number): EffectEvent => ({
		effect: index,
		type: "cleanup",
		value,
	});

	const mount = (index: number) => {
		const spec = plan.effects[index];
		effectReads(spec).forEach(demand);
		const deps = effectDeps(spec);
		const entry = { deps, seen: deps.map(valueOf), value: effectValue(spec) };
		mounted.set(index, entry);
		push("mount", {
			effects: [
				{
					effect: index,
					owed: [run(index, entry.value)],
					idle: false,
					spurious: [],
				},
			],
		});
	};
	// `subscribe` has no cleanup.
	const dispose = (index: number) => {
		const spec = plan.effects[index];
		const entry = mounted.get(index)!;
		mounted.delete(index);
		if (!spec.subscribe) reached.add("dispose");
		push("dispose", {
			effects: [
				{
					effect: index,
					owed: spec.subscribe ? [] : [cleanup(index, entry.value)],
					idle: false,
					spurious: [],
				},
			],
		});
	};
	const read = (node: number, via: ReadVia) => {
		demand(node);
		const value = valueOf(node);
		push("read", { read: via === "toString" ? String(value) : value });
	};

	let settled = src.slice();
	const commit = (
		changed: Array<number>,
		reverted: Array<number>,
		returned?: number
	) => {
		const moved = src
			.map((_, source) => source)
			.filter(source => src[source] !== settled[source]);
		const effects: Array<EffectExpectation> = [];
		for (const [index, entry] of [...mounted].sort((a, b) => a[0] - b[0])) {
			const spec = plan.effects[index];
			const reachable = sourcesIn(reachKnown(entry.deps));
			if (!lookAgain(entry.deps, entry.seen)) {
				if (reachable.some(source => moved.includes(source))) {
					reached.add("filtered");
				}
				if (reachable.some(source => reverted.includes(source))) {
					reached.add("batch-revert");
				}
				effects.push({
					effect: index,
					owed: [],
					idle: true,
					spurious: spec.subscribe
						? [run(index, effectValue(spec))]
						: [cleanup(index, entry.value), run(index, effectValue(spec))],
				});
				continue;
			}
			reached.add("rerun");
			effectReads(spec).forEach(demand);
			const next = effectValue(spec);
			effects.push({
				effect: index,
				owed: spec.subscribe
					? [run(index, next)]
					: [cleanup(index, entry.value), run(index, next)],
				idle: false,
				spurious: [],
			});
			const deps = effectDeps(spec);
			if (!sameNumbers(deps, entry.deps)) reached.add("switch");
			entry.deps = deps;
			entry.seen = deps.map(valueOf);
			entry.value = next;
		}
		settled = src.slice();
		push("commit", { read: returned, effects, changed });
	};

	plan.effects.forEach((spec, index) => {
		if (spec.mounted) mount(index);
	});
	for (const action of plan.actions) {
		switch (action.kind) {
			case "set": {
				const changed = src[action.source] !== action.value;
				src[action.source] = action.value;
				commit(changed ? [action.source] : [], []);
				break;
			}
			case "read":
				read(action.node, action.via);
				break;
			case "toggle":
				if (mounted.has(action.effect)) dispose(action.effect);
				else mount(action.effect);
				break;
			case "batch": {
				const start = src.slice();
				const touched = new Set<number>();
				const readAway = new Set<number>();
				const write = (spec: WriteSpec) => {
					const changed = src[spec.source] !== spec.value;
					src[spec.source] = spec.value;
					if (changed) touched.add(spec.source);
					push("write", { changed: changed ? [spec.source] : [] });
					if (spec.read >= 0) {
						const away = sourcesIn(reachNow([spec.read])).filter(
							source => src[source] !== start[source]
						);
						if (
							spec.read >= sourceCount &&
							reachKnown(mountedDeps()).includes(spec.read) &&
							away.length > 0
						) {
							reached.add("read-in-batch");
							away.forEach(source => readAway.add(source));
						}
						read(spec.read, spec.peek ? "peek" : "value");
					}
				};
				if (action.nested) {
					if (action.inner.length > 0) reached.add("nested");
					action.inner.forEach(write);
					push("inner-end", { read: action.inner.length });
				}
				action.outer.forEach(write);
				const reverted = [...touched].filter(
					source => src[source] === start[source]
				);
				if (reverted.some(source => readAway.has(source))) {
					reached.add("read-in-reverted-batch");
				}
				commit([], reverted, action.outer.length);
				break;
			}
		}
	}
	return { phases, reached: [...reached] };
}

function driver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void
): void {
	const sourceCount = plan.sources.length;
	let events: Array<EffectEvent> = [];
	let evaluated: Array<number> = [];
	let watch: Array<WatchEvent> = [];
	const phase = (kind: PhaseKind, read?: number | string) => {
		observe(
			"phase",
			read === undefined
				? { kind, events, evaluated, watch }
				: { kind, read, events, evaluated, watch }
		);
		events = [];
		evaluated = [];
		watch = [];
	};

	const options = (node: number) =>
		plan.callbacks
			? {
					watched() {
						watch.push({ node, type: "watched" });
					},
					unwatched() {
						watch.push({ node, type: "unwatched" });
					},
				}
			: undefined;
	const sources: Array<Signal<number>> = plan.sources.map((initial, node) =>
		signal(initial, options(node))
	);
	const nodes: Array<ReadonlySignal<number>> = sources.slice();
	plan.computeds.forEach((spec, i) => {
		const node = sourceCount + i;
		nodes.push(
			computed(() => {
				evaluated.push(node);
				switch (spec.op) {
					case "add":
						return nodes[spec.a].value + nodes[spec.b].value;
					case "parity":
						return nodes[spec.a].value % 2;
					case "copy":
						return nodes[spec.a].value;
					case "pick":
						return nodes[spec.c].value % 2 === 1
							? nodes[spec.a].value
							: nodes[spec.b].value;
					case "gate":
						return nodes[spec.c].value % 2 === 1
							? nodes[spec.a].value + nodes[spec.b].value
							: 0;
					case "swap":
						return nodes[spec.c].value % 2 === 1
							? nodes[spec.a].value + nodes[spec.b].value
							: nodes[spec.b].value + nodes[spec.a].value;
				}
			}, options(node))
		);
	});

	const readVia = (node: ReadonlySignal<number>, via: ReadVia) => {
		switch (via) {
			case "value":
				return node.value;
			case "peek":
				return node.peek();
			case "valueOf":
				return node.valueOf();
			case "toJSON":
				return node.toJSON();
			case "toString":
				return node.toString();
		}
	};
	const disposers = new Map<number, () => void>();
	const mount = (index: number) => {
		const spec = plan.effects[index];
		if (spec.subscribe) {
			disposers.set(
				index,
				nodes[spec.a].subscribe(value => {
					events.push({ effect: index, type: "run", value });
				})
			);
			return;
		}
		disposers.set(
			index,
			effect(() => {
				let value: number;
				switch (spec.op) {
					case "read":
						value = nodes[spec.a].value;
						break;
					case "add":
						value = nodes[spec.a].value + nodes[spec.b].value;
						break;
					case "peekAdd":
						value = nodes[spec.a].value + nodes[spec.b].peek();
						break;
					case "pick":
						value =
							nodes[spec.c].value % 2 === 1
								? nodes[spec.a].value
								: nodes[spec.b].value;
						break;
					case "gate":
						value =
							nodes[spec.c].value % 2 === 1
								? nodes[spec.a].value + nodes[spec.b].value
								: 0;
						break;
					case "swap":
						value =
							nodes[spec.c].value % 2 === 1
								? nodes[spec.a].value + nodes[spec.b].value
								: nodes[spec.b].value + nodes[spec.a].value;
						break;
					case "peekGate":
						value = nodes[spec.c].peek() % 2 === 1 ? nodes[spec.a].value : 0;
						break;
				}
				events.push({ effect: index, type: "run", value });
				return () => {
					events.push({ effect: index, type: "cleanup", value });
				};
			})
		);
	};
	const write = (spec: WriteSpec) => {
		sources[spec.source].value = spec.value;
		phase("write");
		if (spec.read >= 0) {
			const node = nodes[spec.read];
			phase("read", spec.peek ? node.peek() : node.value);
		}
	};

	try {
		plan.effects.forEach((spec, index) => {
			if (spec.mounted) {
				mount(index);
				phase("mount");
			}
		});
		for (const action of plan.actions) {
			switch (action.kind) {
				case "set":
					sources[action.source].value = action.value;
					phase("commit");
					break;
				case "read":
					phase("read", readVia(nodes[action.node], action.via));
					break;
				case "toggle": {
					const stop = disposers.get(action.effect);
					if (stop) {
						disposers.delete(action.effect);
						stop();
						phase("dispose");
					} else {
						mount(action.effect);
						phase("mount");
					}
					break;
				}
				case "batch": {
					// The callback returns its number of writes, to check what `batch` returns.
					const returned = batch(() => {
						if (action.nested) {
							const inner = batch(() => {
								action.inner.forEach(write);
								return action.inner.length;
							});
							phase("inner-end", inner);
						}
						action.outer.forEach(write);
						return action.outer.length;
					});
					phase("commit", returned);
					break;
				}
			}
		}
		for (const stop of disposers.values()) stop();
	} catch (error) {
		// Recorded so the checks can reject it.
		observe("error", String(error));
	}
}

const FRESH_READS = "fresh reads";
const RUN_ON_CHANGE = "effects run on change";
const NO_RUN_WITHOUT_CHANGE = "no run without a change";
const LAZY_MEMO = "lazy, memoized computeds";
const WATCHED = "watched and unwatched";

function observedPhases(
	observations: ReadonlyArray<Observation>
): Array<ObservedPhase> {
	return observations
		.filter(observation => observation.checkpoint === "phase")
		.map(observation => observation.value as ObservedPhase);
}

/** Rejects a recorded throw, and a trace that doesn't line up with the model. */
function misaligned(
	observations: ReadonlyArray<Observation>,
	expected: Expected,
	law: string
): Verdict | undefined {
	const thrown = observations.find(
		observation => observation.checkpoint === "error"
	);
	if (thrown !== undefined) {
		return violation("error", `production threw: ${thrown.value}`, law);
	}
	const phases = observedPhases(observations);
	return differs(
		"phases",
		law,
		phases.map(phase => phase.kind),
		expected.phases.map(phase => phase.kind)
	);
}

const at = (i: number, phase: ExpectedPhase) => `phase ${i} (${phase.kind})`;

function checkFreshReads(
	_plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, FRESH_READS);
	if (bad) return bad;
	const phases = observedPhases(observations);
	for (let i = 0; i < phases.length; i++) {
		const bad = differs(
			at(i, expected.phases[i]),
			FRESH_READS,
			phases[i].read,
			expected.phases[i].read
		);
		if (bad) return bad;
	}
	return pass;
}

const eventsOf = (phase: ObservedPhase, index: number) =>
	phase.events.filter(event => event.effect === index);

function checkRunOnChange(
	plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, RUN_ON_CHANGE);
	if (bad) return bad;
	const phases = observedPhases(observations);
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		for (let index = 0; index < plan.effects.length; index++) {
			const got = eventsOf(phases[i], index);
			const mine = want.effects.find(entry => entry.effect === index);
			// No entry means the effect owes nothing in this phase.
			const owed = mine?.owed ?? [];
			if (mine?.idle && got.length > 0) {
				const bad = differs(
					at(i, want),
					RUN_ON_CHANGE,
					got,
					mine.spurious,
					`effect ${index} ran more than once, or with stale values`
				);
				if (bad) return bad;
				continue;
			}
			const bad = differs(
				at(i, want),
				RUN_ON_CHANGE,
				got,
				owed,
				`effect ${index}`
			);
			if (bad) return bad;
		}
	}
	return pass;
}

function checkNoRunWithoutChange(
	_plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, NO_RUN_WITHOUT_CHANGE);
	if (bad) return bad;
	const phases = observedPhases(observations);
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		for (const entry of want.effects) {
			if (!entry.idle) continue;
			const bad = differs(
				at(i, want),
				NO_RUN_WITHOUT_CHANGE,
				eventsOf(phases[i], entry.effect),
				[],
				`effect ${entry.effect} ran although nothing it read changed`
			);
			if (bad) return bad;
		}
	}
	return pass;
}

/**
 * A callback may run when its computed is demanded in this phase, has not
 * run in it yet, and either never ran or a node it read at its last run has
 * changed since: a plain signal that was written, or a computed whose callback
 * returned a new value. Only the trace knows when it last ran, so this walks
 * the trace.
 */
function checkLazyMemo(
	plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, LAZY_MEMO);
	if (bad) return bad;
	const phases = observedPhases(observations);
	const lastDeps = new Map<number, Array<number>>();
	const lastValue = new Map<number, number>();
	const stale = new Set<number>();
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		const ran = new Set<number>();
		// A computed that already ran in this phase has seen the change.
		const changed = (dep: number) => {
			for (const [node, deps] of lastDeps) {
				if (deps.includes(dep) && !ran.has(node)) stale.add(node);
			}
		};
		want.changed.forEach(changed);
		for (const node of phases[i].evaluated) {
			const name = `computed ${node - plan.sources.length}`;
			if (!want.demanded.includes(node)) {
				return violation(
					at(i, want),
					`${name} ran although nothing read it`,
					LAZY_MEMO
				);
			}
			if (ran.has(node)) {
				return violation(
					at(i, want),
					`${name} ran twice for one read or commit`,
					LAZY_MEMO
				);
			}
			if (lastDeps.has(node) && !stale.has(node)) {
				return violation(
					at(i, want),
					`${name} ran again although nothing it read changed`,
					LAZY_MEMO
				);
			}
			ran.add(node);
			stale.delete(node);
			lastDeps.set(node, want.depsOf[String(node)]);
			const value = want.valueOf[String(node)];
			if (lastValue.get(node) !== value) changed(node);
			lastValue.set(node, value);
		}
	}
	return pass;
}

/**
 * Effects may hand a node over in either order within a commit, so a node
 * the model says can change hands may fire one extra pair of callbacks.
 */
function checkWatched(
	plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, WATCHED);
	if (bad) return bad;
	const phases = observedPhases(observations);
	// Without callbacks there is nothing to compare.
	const nodeCount = plan.callbacks
		? plan.sources.length + plan.computeds.length
		: 0;
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		const before = i === 0 ? [] : expected.phases[i - 1].watched;
		for (let node = 0; node < nodeCount; node++) {
			const was = before.includes(node);
			const fired = phases[i].watch
				.filter(event => event.node === node)
				.map(event => event.type);
			for (let j = 0; j < fired.length; j++) {
				if ((fired[j] === "watched") === (j % 2 === 0 ? was : !was)) {
					return violation(
						at(i, want),
						`node ${node}: ${fired[j]} fired twice in a row`,
						WATCHED
					);
				}
			}
			const bad = differs(
				at(i, want),
				WATCHED,
				fired.length % 2 === 0 ? was : !was,
				want.watched.includes(node),
				`node ${node} watched`
			);
			if (bad) return bad;
			if (fired.length > (want.churn.includes(node) ? 3 : 1)) {
				return violation(
					at(i, want),
					`node ${node}: callbacks fired although its readers kept it`,
					WATCHED
				);
			}
		}
	}
	return pass;
}

const add = (a: number, b: number): ComputedSpec => ({ op: "add", a, b, c: 0 });
const parity = (a: number): ComputedSpec => ({ op: "parity", a, b: 0, c: 0 });
const copy = (a: number): ComputedSpec => ({ op: "copy", a, b: 0, c: 0 });
const pick = (c: number, a: number, b: number): ComputedSpec => ({
	op: "pick",
	a,
	b,
	c,
});
const gate = (c: number, a: number, b: number): ComputedSpec => ({
	op: "gate",
	a,
	b,
	c,
});
const watcher = (node: number, subscribe = false): EffectSpec => ({
	op: "read",
	a: node,
	b: 0,
	c: 0,
	subscribe,
	mounted: true,
});
const set = (source: number, next: number): ActionSpec => ({
	kind: "set",
	target: source,
	value: next,
	nested: false,
	writes: [],
});
const toggle = (index: number): ActionSpec => ({
	kind: "toggle",
	target: index,
	value: 0,
	nested: false,
	writes: [],
});
const put = (source: number, next: number, read = -1): WriteSpec => ({
	source,
	value: next,
	read,
	peek: false,
});
const inBatch = (writes: Array<WriteSpec>, nested = false): ActionSpec => ({
	kind: "batch",
	target: 0,
	value: 0,
	nested,
	writes,
});

/** The history, continued with actions of a generated one. */
const after =
	(history: History) =>
	(generated: History): History => ({
		...history,
		actions: [...history.actions, ...generated.actions].slice(0, MAX_ACTIONS),
	});

const histories = {
	arbitrary: historyArbitrary,
	runs: 100,
	fixedSeeds: [1, 20261211],
	states: [
		"rerun",
		"filtered",
		"batch-revert",
		"read-in-batch",
		"switch",
		"nested",
		"dispose",
		"read-in-reverted-batch",
	],
	constructed: [
		{
			name: "two writes in a batch reach an effect through a computed",
			enters: ["rerun"],
			build: after({
				callbacks: true,
				sources: [1, 2],
				computeds: [add(0, 1)],
				effects: [watcher(2)],
				actions: [inBatch([put(0, 3), put(1, 3)])],
			}),
		},
		{
			name: "a computed that keeps its value stops the change",
			enters: ["filtered"],
			build: after({
				callbacks: true,
				sources: [1],
				computeds: [parity(0)],
				effects: [watcher(1)],
				actions: [set(0, 3), set(0, 2)],
			}),
		},
		{
			name: "a computed behind one that keeps its value does not run",
			enters: ["filtered"],
			build: after({
				callbacks: true,
				sources: [1],
				computeds: [parity(0), copy(1)],
				effects: [watcher(2)],
				actions: [set(0, 3)],
			}),
		},
		{
			name: "a batch that puts a signal back",
			enters: ["batch-revert"],
			build: after({
				callbacks: true,
				sources: [2],
				computeds: [copy(0)],
				effects: [watcher(1), watcher(0, true)],
				actions: [inBatch([put(0, 0), put(0, 2)])],
			}),
		},
		{
			name: "a watched computed is read inside a batch",
			enters: ["read-in-batch", "rerun"],
			build: after({
				callbacks: true,
				sources: [0],
				computeds: [add(0, 0), add(0, 1)],
				effects: [watcher(1), watcher(2)],
				actions: [inBatch([put(0, 1, 1)])],
			}),
		},
		{
			name: "a watched computed is read inside a batch that puts its signal back",
			enters: ["read-in-reverted-batch", "read-in-batch", "batch-revert"],
			build: after({
				callbacks: true,
				sources: [2],
				computeds: [add(0, 0)],
				effects: [watcher(1)],
				actions: [inBatch([put(0, 0, 1), put(0, 2)])],
			}),
		},
		{
			name: "a watched computed is read while its signal leaves and comes back twice",
			enters: ["read-in-reverted-batch"],
			build: after({
				callbacks: true,
				sources: [0],
				computeds: [copy(0)],
				effects: [watcher(1)],
				actions: [
					inBatch([put(0, 1, 1), put(0, 0, 1), put(0, 1, 1), put(0, 0, 1)]),
				],
			}),
		},
		{
			name: "a computed switches the branch it reads",
			enters: ["switch", "rerun"],
			build: after({
				callbacks: true,
				sources: [1, 2, 3],
				computeds: [pick(0, 1, 2)],
				effects: [watcher(3)],
				actions: [set(0, 0), set(1, 0), set(2, 1), set(0, 1)],
			}),
		},
		{
			name: "an effect stops reading a computed that also changed",
			enters: ["switch", "rerun"],
			build: after({
				callbacks: true,
				sources: [1, 1, 1],
				computeds: [copy(2)],
				effects: [
					{ op: "gate", a: 1, b: 3, c: 0, subscribe: false, mounted: true },
				],
				actions: [
					inBatch([put(0, 3), put(1, 2), put(2, 2)]),
					inBatch([put(0, 2), put(1, 3), put(2, 3)]),
				],
			}),
		},
		{
			name: "a computed gains and drops two dependencies at once",
			enters: ["switch", "rerun"],
			build: after({
				callbacks: false,
				sources: [1, 2],
				computeds: [copy(0), gate(0, 2, 1)],
				effects: [watcher(3), watcher(1, true)],
				actions: [set(0, 2), set(1, 3), set(0, 3), set(1, 1), set(0, 0)],
			}),
		},
		{
			name: "an unwatched computed drops a computed it read",
			enters: ["switch"],
			build: after({
				callbacks: true,
				sources: [1, 3],
				computeds: [copy(1), gate(0, 2, 1)],
				effects: [],
				actions: [
					{ kind: "value", target: 3, value: 0, nested: false, writes: [] },
					set(0, 2),
					{ kind: "peek", target: 3, value: 0, nested: false, writes: [] },
					set(0, 1),
					{ kind: "toJSON", target: 3, value: 0, nested: false, writes: [] },
				],
			}),
		},
		{
			name: "an effect reads its dependencies in a new order",
			enters: ["switch", "rerun"],
			build: after({
				callbacks: true,
				sources: [1, 2, 3],
				computeds: [{ op: "swap", a: 1, b: 2, c: 0 }],
				effects: [
					{ op: "swap", a: 1, b: 2, c: 0, subscribe: false, mounted: true },
					watcher(3),
				],
				actions: [set(0, 2), set(1, 0), set(0, 3), set(2, 1)],
			}),
		},
		{
			name: "a nested batch waits for the outer one",
			enters: ["nested", "rerun"],
			build: after({
				callbacks: true,
				sources: [0, 0],
				computeds: [],
				effects: [watcher(0), watcher(1)],
				actions: [inBatch([put(0, 1), put(1, 1)], true)],
			}),
		},
		{
			name: "a disposed effect cleans up once and stays quiet",
			enters: ["dispose", "rerun"],
			build: after({
				callbacks: true,
				sources: [0],
				computeds: [copy(0)],
				effects: [watcher(1)],
				actions: [set(0, 1), toggle(0), set(0, 2), toggle(0), set(0, 3)],
			}),
		},
	],
};

const reachedStates = (
	_plan: Plan,
	_trace: ReadonlyArray<Observation>,
	expected: Expected
) => expected.reached;

/** Rewrites the first phase that `change` accepts; undefined when none does. */
function corruptPhase(
	trace: ReadonlyArray<Observation>,
	change: (phase: ObservedPhase, i: number) => ObservedPhase | undefined
): ReadonlyArray<Observation> | undefined {
	let i = -1;
	let done = false;
	const next = trace.map(observation => {
		if (observation.checkpoint !== "phase") return observation;
		i++;
		if (done) return observation;
		const changed = change(observation.value as ObservedPhase, i);
		if (changed === undefined) return observation;
		done = true;
		return { checkpoint: "phase", value: changed };
	});
	return done ? next : undefined;
}

oracleProperty({
	id: "signals-core/fresh-reads",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every graph of signals and computeds and every history of writes and batches, a read of any node with `.value` or `.peek()`, inside or outside a batch, returns the value recomputed from the plain signals at that moment, `batch(fn)` returns what `fn` returned, and no legal history throws.",
		authority:
			'packages/core/README.md, `signal(initialValue)`: "Changing a signal\'s value synchronously updates every computed and effect that depends on that signal, ensuring your app state is always consistent." `batch` JSDoc in src/index.ts: "Accessing a signal that has been modified within a batch will reflect its updated value." and "@returns The value returned by the callback."',
		limits:
			"Values are integers from 0 to 3 and their sums. Computeds add, take parity, copy, pick one of two nodes, or read up to three nodes behind a condition; none throws or forms a cycle. Graphs have at most 3 signals and 5 computeds.",
	},
	histories,
	resolve,
	model,
	reached: reachedStates,
	driver,
	check: checkFreshReads,
	// Shortcuts that change no value can only be held by a bound on work.
	work: { ratio: 1 },
	calibrations: [
		{
			name: "a read that is off by one",
			law: FRESH_READS,
			history: { constructed: "a watched computed is read inside a batch" },
			corrupt: trace =>
				corruptPhase(trace, phase =>
					typeof phase.read === "number"
						? { ...phase, read: phase.read + 1 }
						: undefined
				),
		},
	],
});

oracleProperty({
	id: "signals-core/effects-run-on-change",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every effect and every commit (a write outside a batch, or the return of the outermost batch), if a node the effect read on its last run has a different value, the effect runs exactly once, after its previous cleanup, and reads fresh values. It runs once when created, its cleanup runs once when it is disposed, and it never runs again inside a batch, on a read, or after disposal.",
		authority:
			'packages/core/README.md, `batch(fn)`: "combine multiple signal writes into one single update that is triggered at the end when the callback completes" and "Batches can be nested and updates will be flushed when the outermost batch call completes." `effect(fn)`: "The cleanup function gets run once, either when the effect callback is next called or when the effect gets disposed, whichever happens first."',
		limits:
			"The order in which two different effects run in one commit is not checked. Effects do not write signals, throw, nest, or dispose themselves, and none is created inside a batch. An effect that runs once although nothing it read changed passes this law; the law `no run without a change` judges it.",
	},
	histories,
	resolve,
	model,
	reached: reachedStates,
	driver,
	check: checkRunOnChange,
	calibrations: [
		{
			name: "an effect that runs twice in one commit",
			law: RUN_ON_CHANGE,
			history: {
				constructed: "two writes in a batch reach an effect through a computed",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "commit" && phase.events.length > 0
						? { ...phase, events: [...phase.events, ...phase.events] }
						: undefined
				),
		},
		{
			name: "an effect that runs inside the batch",
			law: RUN_ON_CHANGE,
			history: { constructed: "a nested batch waits for the outer one" },
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "inner-end"
						? {
								...phase,
								events: [{ effect: 0, type: "run", value: 1 }],
							}
						: undefined
				),
		},
		{
			name: "a dispose that skips the cleanup",
			law: RUN_ON_CHANGE,
			history: {
				constructed: "a disposed effect cleans up once and stays quiet",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "dispose" ? { ...phase, events: [] } : undefined
				),
		},
	],
});

oracleProperty({
	id: "signals-core/no-run-without-change",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every effect and every commit, if every node the effect read on its last run still has the value the effect saw, the effect does not run.",
		authority:
			'packages/core/test/signal.test.tsx: "should not rerun an effect for a no-op batch assignment", "should not rerun an effect subscribed through a computed for a no-op batch assignment", and "should not recompute if the effect has been notified about changes, but no direct dependency has actually changed". packages/core/README.md: "Signals automatically optimize state updates behind the scenes to trigger the fewest updates necessary."',
		limits:
			"Values are compared with `!==`, as `signal` does. A value that changes and changes back across two separate commits is two changes; only a batch can hide one.",
	},
	histories,
	resolve,
	model,
	reached: reachedStates,
	driver,
	check: checkNoRunWithoutChange,
	calibrations: [
		{
			name: "an effect that runs although its computed kept its value",
			law: NO_RUN_WITHOUT_CHANGE,
			history: {
				constructed: "a computed that keeps its value stops the change",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "commit"
						? {
								...phase,
								events: [
									{ effect: 0, type: "cleanup", value: 1 },
									{ effect: 0, type: "run", value: 1 },
								],
							}
						: undefined
				),
		},
	],
});

oracleProperty({
	id: "signals-core/lazy-memoized-computeds",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every computed, its callback runs only when something reads it: a read of it or of a computed that reads it, an effect being created, or a commit in which an effect or computed looks again at what it read last time. A reader looks in the order it read, and from the first node that changed it runs again, so a computed it read only after that node is not read. The callback runs at most once per read or commit, and after its first run only if a node it read at its previous run has changed since: a plain signal that was written, or a computed whose callback returned a new value.",
		authority:
			'packages/core/README.md: "They are lazy by default and automatically skip signals that no one listens to." `effect(fn)`: "Even the computed `fullName` signal won\'t change, because it knows that no one listens to it." packages/core/test/signal.test.tsx: "should not recompute dependencies unnecessarily", "should not recompute dependencies out of order", "should bail out if result is the same" and "should only update every signal once (diamond graph)".',
		limits:
			"This is an upper bound on callback runs. It does not require a run: the law `fresh reads` does, through the value. A signal that changes and changes back still permits one run.",
	},
	histories,
	resolve,
	model,
	reached: reachedStates,
	driver,
	check: checkLazyMemo,
	calibrations: [
		{
			name: "a computed that runs twice for one commit",
			law: LAZY_MEMO,
			history: {
				constructed: "two writes in a batch reach an effect through a computed",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "commit" && phase.evaluated.length > 0
						? {
								...phase,
								evaluated: [...phase.evaluated, ...phase.evaluated],
							}
						: undefined
				),
		},
		{
			name: "a computed that runs on a write nobody reads yet",
			law: LAZY_MEMO,
			history: {
				constructed: "two writes in a batch reach an effect through a computed",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "write" ? { ...phase, evaluated: [2] } : undefined
				),
		},
		{
			name: "a computed that runs although the computed it reads kept its value",
			law: LAZY_MEMO,
			history: {
				constructed: "a computed behind one that keeps its value does not run",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "commit"
						? { ...phase, evaluated: [...phase.evaluated, 2] }
						: undefined
				),
		},
	],
});

oracleProperty({
	id: "signals-core/watched-unwatched",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every signal or computed created with `watched` and `unwatched` options, `watched` is called when the first effect comes to depend on it, directly or through computeds, `unwatched` when the last one stops, neither is called twice in a row, and neither is called for a node whose readers all kept it.",
		authority:
			'packages/core/README.md, `signal(initialValue)`: "be notified when the signal gains its first subscriber and loses its last subscriber". packages/core/test/signal.test.tsx: "should call watched when first subscription occurs".',
		limits:
			"Within one commit a node may be released by one reader and taken by another in either order; the check accepts both, and compares the node's state at the end of each phase. A node that goes from unwatched to watched may fire one extra pair. The callbacks do not write signals.",
	},
	histories,
	resolve,
	model,
	reached: reachedStates,
	driver,
	check: checkWatched,
	calibrations: [
		{
			name: "a watched callback that never fires",
			law: WATCHED,
			history: { constructed: "a nested batch waits for the outer one" },
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.watch.length > 0 ? { ...phase, watch: [] } : undefined
				),
		},
		{
			name: "a signal that is released and taken again by the effect that kept it",
			law: WATCHED,
			history: {
				constructed: "two writes in a batch reach an effect through a computed",
			},
			corrupt: trace =>
				corruptPhase(trace, phase =>
					phase.kind === "commit"
						? {
								...phase,
								watch: [
									{ node: 0, type: "unwatched" },
									{ node: 0, type: "watched" },
								],
							}
						: undefined
				),
		},
	],
});
