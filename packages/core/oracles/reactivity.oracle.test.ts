/**
 * This oracle owns the reactive graph's promise that what a caller reads, and
 * what an effect is told, always matches the current values of the plain
 * signals: checked on every `.value` / `.peek()` read and on every effect
 * run, cleanup and `watched` / `unwatched` callback. It owns `signal`,
 * `computed`, `effect` and `batch` in `src/index.ts`.
 *
 * ```ts
 * computed(() => a.value + b.value).value // → a + b, recomputed from the signals as they are now
 * a.value = 1                             // → each effect that read a changed value runs once, after its cleanup
 * batch(() => { a.value = 1; b.value = 2 }) // → one run per affected effect, when the outermost batch returns
 * batch(() => { a.value = 1; a.value = 0 }) // → no effect runs when a was 0: nothing it read changed
 * computed(fn).value                      // → fn runs only when read, and only after a signal it read changed
 * ```
 *
 * Does an effect that reads `double` run after
 * `batch(() => { foo.value = 0; double.value; foo.value = 42 })` when `foo`
 * was already 42? It must not. The read inside the batch evaluates `double`
 * at the intermediate value, but by the commit nothing the effect read has
 * changed, exactly as when the batch does not read `double` at all.
 *
 * Three moving parts make the behavior. The **commit**: a write outside a
 * batch, or the return of the outermost `batch`, is the only moment effects
 * run. The **last read**: each effect and computed remembers which nodes it
 * read on its last run, and only those can wake it. The **filter**: a
 * computed that re-evaluates to the same value stops the change there.
 *
 * Fresh reads. For every graph and every history of writes and batches, a
 * read of any signal or computed, inside or outside a batch, returns the
 * value recomputed from the plain signals at that moment, and `batch(fn)`
 * returns what `fn` returned. README: "Changing a
 * signal's value synchronously updates every computed and effect that depends
 * on that signal, ensuring your app state is always consistent."
 *
 * Effects run on change. For every effect and every commit, if a node it
 * read on its last run has a different value, it runs exactly once, after
 * its previous cleanup, and sees fresh values; it runs once when created;
 * its cleanup runs once when it is disposed; and it never runs inside a
 * batch or after disposal. README: "combine multiple signal writes into one
 * single update that is triggered at the end when the callback completes".
 *
 * No run without a change. For every effect and every commit, if every node
 * it read on its last run still has the value it saw, the effect does not
 * run. Test: "should not rerun an effect subscribed through a computed for a
 * no-op batch assignment".
 *
 * Lazy, memoized computeds. For every computed, its callback runs only while
 * something reads it (a read, or an effect at a commit), at most once per
 * read or commit, and never again until a plain signal it depended on has
 * changed. A reader that runs again no longer reads what it read after the
 * first node that changed, so a computed read only there does not run.
 * README: "They are lazy by default and automatically skip signals that no
 * one listens to." Test: "should not recompute dependencies out of order".
 *
 * Watched and unwatched. For every signal or computed, `watched` fires when
 * the first effect comes to depend on it, directly or through computeds, and
 * `unwatched` when the last one stops. README: "notified when the signal
 * gains its first subscriber and loses its last subscriber".
 *
 * The model keeps the plain signals' values and recomputes everything else
 * from them each time: no versions, no flags, no cache. Histories build a
 * small graph (up to 3 signals, 5 computeds over earlier nodes, 3 effects)
 * and run writes, batches with reads in the middle, nested batches, reads
 * through `.value`, `.peek()`, `valueOf`, `toJSON` and `toString`, and effect
 * creation or disposal over it. The driver records one
 * observation per phase: the value read, each effect's runs and cleanups,
 * each computed callback that ran, and each `watched` / `unwatched` call.
 * The order in which two different effects run in one commit is left free.
 *
 * Limits: effects here do not write signals, throw, or nest; computeds do
 * not throw or form cycles; values are small integers compared with `!==`.
 * `untracked`, `action`, `createModel` and `asyncComputed` are other
 * contracts.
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

// ---------------------------------------------------------------------------
// Histories: a graph and a list of actions, as plain data.
//
// Node numbers: plain signals first (0 .. S-1), then computeds in order. A
// computed refers only to earlier nodes, so every graph is acyclic. Indexes
// in a raw history are any natural number; `resolve` folds them into range,
// so every generated and every shrunk history is legal.
// ---------------------------------------------------------------------------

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
		{ maxLength: 10 }
	),
});

/**
 * Folds raw indexes into range and appends a read of every node, so each
 * history ends by looking at the whole graph.
 */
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

// ---------------------------------------------------------------------------
// What the driver records, and what the model expects, for each phase.
//
// A phase is one moment the contract speaks about: an effect being created
// or disposed, a read, one write inside a batch, the end of an inner batch,
// or a commit.
// ---------------------------------------------------------------------------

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
	 * True at a commit where nothing the effect last read has changed. `owed`
	 * is then empty, and `spurious` is the one sequence that the law "effects
	 * run on change" still tolerates: a single extra run with fresh values.
	 * The law "no run without a change" rejects it.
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
	/** For each demanded computed, the plain signals it depends on right now. */
	sourcesOf: Record<string, Array<number>>;
	/** Every node an effect depends on after this phase. */
	watched: Array<number>;
}

interface Expected {
	phases: Array<ExpectedPhase>;
	reached: Array<string>;
}

// ---------------------------------------------------------------------------
// The model: the plain signals' values, and everything else recomputed from
// them. It never reads production.
// ---------------------------------------------------------------------------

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

	// Fresh reads: a node's value is a function of the plain signals alone.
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
	// The last read: the nodes a callback reads, in the order it reads them,
	// given the values now.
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
	// `peek()` reads without depending: README, "you don't want the effect to
	// be subscribed to that signal".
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

	// Lazy computeds: the computeds that the current phase reads. A reader
	// looks again at what it read last time, in the order it read it, and
	// stops at the first node whose value differs: from there it runs again
	// and reads whatever the values now lead it to. A computed that is only
	// read after that point is not read in this phase. Test: "should not
	// recompute dependencies out of order".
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

	const push = (
		kind: PhaseKind,
		parts: {
			read?: number | string;
			effects?: Array<EffectExpectation>;
			changed?: Array<number>;
		}
	) => {
		const sourcesOf: Record<string, Array<number>> = {};
		for (const node of demanded) {
			sourcesOf[String(node)] = sourcesIn(reachNow([node]));
		}
		const phase: ExpectedPhase = {
			kind,
			effects: parts.effects ?? [],
			changed: parts.changed ?? [],
			demanded: [...demanded].sort((a, b) => a - b),
			sourcesOf,
			watched: reachKnown(mountedDeps()),
		};
		if (parts.read !== undefined) phase.read = parts.read;
		phases.push(phase);
		demanded = new Set();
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

	// Effects run on change: an effect runs once when it is created.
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
	// Its cleanup runs once when it is disposed (`subscribe` has no cleanup).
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

	// The commit: each effect whose last read changed runs once, after its
	// cleanup; every other effect stays quiet.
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
						? [run(index, entry.value)]
						: [cleanup(index, entry.value), run(index, entry.value)],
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
				let readAway = false;
				const write = (spec: WriteSpec) => {
					const changed = src[spec.source] !== spec.value;
					src[spec.source] = spec.value;
					if (changed) touched.add(spec.source);
					push("write", { changed: changed ? [spec.source] : [] });
					if (spec.read >= 0) {
						const away = [...touched].filter(
							source => src[source] !== start[source]
						);
						if (
							spec.read >= sourceCount &&
							reachKnown(mountedDeps()).includes(spec.read) &&
							sourcesIn(reachNow([spec.read])).some(source =>
								away.includes(source)
							)
						) {
							reached.add("read-in-batch");
							readAway = true;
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
				if (readAway && reverted.length > 0) {
					reached.add("read-in-reverted-batch");
				}
				commit([], reverted, action.outer.length);
				break;
			}
		}
	}
	return { phases, reached: [...reached] };
}

// ---------------------------------------------------------------------------
// The driver: builds the graph with the real `signal`, `computed`, `effect`
// and `subscribe`, runs the actions, and records one observation per phase.
// ---------------------------------------------------------------------------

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
					// `batch` returns what its callback returned; the callback
					// returns how many writes it made.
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
		// Release what the history created. Events after this are not observed.
		for (const stop of disposers.values()) stop();
	} catch (error) {
		// A throw is an observation, so the check can reject it by name.
		observe("error", String(error));
	}
}

// ---------------------------------------------------------------------------
// The checks: one per law, each over the same observations.
// ---------------------------------------------------------------------------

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

/**
 * Every law promises that a legal history does not throw, and every check
 * reads phase `i` of the trace against phase `i` of the model. So each check
 * first rejects a recorded throw, and a trace whose phases do not line up.
 */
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
			// An effect the phase says nothing about owes no event: it is not
			// created yet, already disposed, or this is not a commit.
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
 * The model says which computeds something reads in each phase, and which
 * plain signals changed. Whether a computed's callback may run also depends
 * on when it last ran, which only the trace knows, so this check walks the
 * trace: a callback may run when its computed is read in this phase, has not
 * run in it yet, and either never ran or has seen one of the plain signals
 * it depended on change since.
 */
function checkLazyMemo(
	plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, LAZY_MEMO);
	if (bad) return bad;
	const phases = observedPhases(observations);
	const lastSources = new Map<number, Array<number>>();
	const stale = new Set<number>();
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		for (const [node, sources] of lastSources) {
			if (sources.some(source => want.changed.includes(source))) {
				stale.add(node);
			}
		}
		const ran = new Set<number>();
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
			if (lastSources.has(node) && !stale.has(node)) {
				return violation(
					at(i, want),
					`${name} ran again although no signal it depends on changed`,
					LAZY_MEMO
				);
			}
			ran.add(node);
			stale.delete(node);
			lastSources.set(node, want.sourcesOf[String(node)]);
		}
	}
	return pass;
}

/**
 * Two effects may hand a node over in either order inside one commit, so a
 * node may be released and taken again. Each callback must still be a real
 * change, and the node must end the phase as the model says.
 */
function checkWatched(
	plan: Plan,
	observations: ReadonlyArray<Observation>,
	expected: Expected
): Verdict {
	const bad = misaligned(observations, expected, WATCHED);
	if (bad) return bad;
	const phases = observedPhases(observations);
	const watched = new Set<number>();
	// Nodes created without the callbacks have nothing to report: the history
	// still has to run without a throw, which the lines above checked.
	const nodeCount = plan.callbacks
		? plan.sources.length + plan.computeds.length
		: 0;
	for (let i = 0; i < phases.length; i++) {
		const want = expected.phases[i];
		for (const event of phases[i].watch) {
			const on = event.type === "watched";
			if (watched.has(event.node) === on) {
				return violation(
					at(i, want),
					`node ${event.node}: ${event.type} fired twice in a row`,
					WATCHED
				);
			}
			if (on) watched.add(event.node);
			else watched.delete(event.node);
		}
		for (let node = 0; node < nodeCount; node++) {
			const bad = differs(
				at(i, want),
				WATCHED,
				watched.has(node),
				want.watched.includes(node),
				`node ${node} watched`
			);
			if (bad) return bad;
		}
	}
	return pass;
}

// ---------------------------------------------------------------------------
// Constructed histories: each edge the laws depend on, reached on every run.
// ---------------------------------------------------------------------------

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
			// README, `batch(fn)`: two writes, one run of the effect.
			name: "two writes in a batch reach an effect through a computed",
			enters: ["rerun"],
			build: (): History => ({
				callbacks: true,
				sources: [1, 2],
				computeds: [add(0, 1)],
				effects: [watcher(2)],
				actions: [inBatch([put(0, 3), put(1, 3)])],
			}),
		},
		{
			// Test: "should not recompute if the effect has been notified about
			// changes, but no direct dependency has actually changed".
			name: "a computed that keeps its value stops the change",
			enters: ["filtered"],
			build: (): History => ({
				callbacks: true,
				sources: [1],
				computeds: [parity(0)],
				effects: [watcher(1)],
				actions: [set(0, 3), set(0, 2)],
			}),
		},
		{
			// Test: "should not rerun an effect subscribed through a computed for
			// a no-op batch assignment".
			name: "a batch that puts a signal back",
			enters: ["batch-revert"],
			build: (): History => ({
				callbacks: true,
				sources: [2],
				computeds: [copy(0)],
				effects: [watcher(1), watcher(0, true)],
				actions: [inBatch([put(0, 0), put(0, 2)])],
			}),
		},
		{
			// README, `batch(fn)`: "Logs: 2, despite being inside batch".
			name: "a watched computed is read inside a batch",
			enters: ["read-in-batch", "rerun"],
			build: (): History => ({
				callbacks: true,
				sources: [0],
				computeds: [add(0, 0), add(0, 1)],
				effects: [watcher(1), watcher(2)],
				actions: [inBatch([put(0, 1, 1)])],
			}),
		},
		{
			// The same test, with one read of the computed inside the batch.
			name: "a watched computed is read inside a batch that puts its signal back",
			enters: ["read-in-reverted-batch", "read-in-batch", "batch-revert"],
			build: (): History => ({
				callbacks: true,
				sources: [2],
				computeds: [add(0, 0)],
				effects: [watcher(1)],
				actions: [inBatch([put(0, 0, 1), put(0, 2)])],
			}),
		},
		{
			// Test: "should support lazy branches".
			name: "a computed switches the branch it reads",
			enters: ["switch", "rerun"],
			build: (): History => ({
				callbacks: true,
				sources: [1, 2, 3],
				computeds: [pick(0, 1, 2)],
				effects: [watcher(3)],
				actions: [set(0, 0), set(1, 0), set(2, 1), set(0, 1)],
			}),
		},
		{
			// Test: "should not recompute dependencies out of order". The effect
			// reads signal 0, then signal 1, then the computed; once signal 0
			// turns even it reads neither, so the computed must not run.
			name: "an effect stops reading a computed that also changed",
			enters: ["switch", "rerun"],
			build: (): History => ({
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
			// A computed that reads a signal, a computed over that signal, and
			// drops both again, with no callbacks on the nodes.
			name: "a computed gains and drops two dependencies at once",
			enters: ["switch", "rerun"],
			build: (): History => ({
				callbacks: false,
				sources: [1, 2],
				computeds: [copy(0), gate(0, 2, 1)],
				effects: [watcher(3), watcher(1, true)],
				actions: [set(0, 2), set(1, 3), set(0, 3), set(1, 1), set(0, 0)],
			}),
		},
		{
			// Nothing watches these computeds: one drops the other, and reads
			// alone keep both correct.
			name: "an unwatched computed drops a computed it read",
			enters: ["switch"],
			build: (): History => ({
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
			// The same three nodes read in another order on the next run.
			name: "an effect reads its dependencies in a new order",
			enters: ["switch", "rerun"],
			build: (): History => ({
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
			// README, `batch(fn)`: "Batches can be nested and updates will be
			// flushed when the outermost batch call completes."
			name: "a nested batch waits for the outer one",
			enters: ["nested", "rerun"],
			build: (): History => ({
				callbacks: true,
				sources: [0, 0],
				computeds: [],
				effects: [watcher(0), watcher(1)],
				actions: [inBatch([put(0, 1), put(1, 1)], true)],
			}),
		},
		{
			// README, `effect(fn)`: "Logs: cleanup 1" on dispose, then nothing.
			name: "a disposed effect cleans up once and stays quiet",
			enters: ["dispose", "rerun"],
			build: (): History => ({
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
	// A nested `batch` only joins the outer one, and a second read of an
	// unchanged computed returns at once: both are shortcuts that change no
	// value, so the law that holds them is a bound on work.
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
			"For every effect and every commit (a write outside a batch, or the return of the outermost batch), if a node the effect read on its last run has a different value, the effect runs exactly once, after its previous cleanup, and reads fresh values. It runs once when created, its cleanup runs once when it is disposed, and it never runs inside a batch, on a read, or after disposal.",
		authority:
			'packages/core/README.md, `batch(fn)`: "combine multiple signal writes into one single update that is triggered at the end when the callback completes" and "Batches can be nested and updates will be flushed when the outermost batch call completes." `effect(fn)`: "The cleanup function gets run once, either when the effect callback is next called or when the effect gets disposed, whichever happens first."',
		limits:
			"The order in which two different effects run in one commit is not checked. Effects do not write signals, throw, nest, or dispose themselves. An effect that runs once although nothing it read changed passes this law; the law `no run without a change` judges it.",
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
			"For every computed, its callback runs only when something reads it: a read of it or of a computed that reads it, an effect being created, or a commit in which an effect or computed looks again at what it read last time. A reader looks in the order it read, and from the first node that changed it runs again, so a computed it read only after that node is not read. The callback runs at most once per read or commit, and after its first run only if a plain signal it depended on at its previous run has changed since.",
		authority:
			'packages/core/README.md: "They are lazy by default and automatically skip signals that no one listens to." `effect(fn)`: "Even the computed `fullName` signal won\'t change, because it knows that no one listens to it." packages/core/test/signal.test.tsx: "should not recompute dependencies unnecessarily", "should not recompute dependencies out of order" and "should only update every signal once (diamond graph)".',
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
	],
});

oracleProperty({
	id: "signals-core/watched-unwatched",
	owns: ["src/index.ts"],
	law: {
		statement:
			"For every signal or computed created with `watched` and `unwatched` options, `watched` is called when the first effect comes to depend on it, directly or through computeds, `unwatched` when the last one stops, and neither is called twice in a row.",
		authority:
			'packages/core/README.md, `signal(initialValue)`: "be notified when the signal gains its first subscriber and loses its last subscriber". packages/core/test/signal.test.tsx: "should call watched when first subscription occurs".',
		limits:
			"Within one commit a node may be released by one effect and taken by another in either order; the check accepts both, and compares the node's state at the end of each phase. The callbacks do not write signals.",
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
	],
});
