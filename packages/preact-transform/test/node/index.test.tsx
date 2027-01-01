import { signal } from "../../../core/src/index";
import { describe, it, expect } from "vitest";
import { transformSync } from "@babel/core";
import prettier from "prettier";
import signalsTransform, { PluginOptions } from "../../src/index";

const format = (code: string) => prettier.format(code, { parser: "babel" });

function transformCode(
	code: string,
	options?: PluginOptions,
	filename?: string,
	cjs?: boolean
) {
	const signalsPluginConfig: any[] = [signalsTransform];
	if (options) {
		signalsPluginConfig.push(options);
	}

	const result = transformSync(code, {
		filename,
		plugins: [signalsPluginConfig],
		parserOpts: { plugins: ["jsx"] },
		sourceType: cjs ? "script" : undefined,
	});

	return result?.code || "";
}

async function runTest(
	input: string,
	expected: string,
	options: PluginOptions = { enabled: true },
	filename?: string,
	cjs?: boolean
) {
	const output = transformCode(input, options, filename, cjs);
	expect(await format(output)).to.equal(await format(expected));
}

describe("Preact Signals Babel Transform", () => {
	describe("signal naming", () => {
		const DEBUG_OPTIONS = { enabled: true };

		const runDebugTest = async (
			inputCode: string,
			expectedOutput: string,
			fileName: string
		) => {
			await runTest(inputCode, expectedOutput, DEBUG_OPTIONS, fileName);
		};

		it("injects names for signal calls", async () => {
			const inputCode = `
				function MyComponent() {
					const count = signal(0);
					const double = computed(() => count.value * 2);
					return <div>{double.value}</div>;
				}
			`;

			const expectedOutput = `
				function MyComponent() {
					const count = signal(0, {
						name: "count (Component.js:3)",
					});
					const double = computed(() => count.value * 2, {
						name: "double (Component.js:4)",
					});
					return <div>{double.value}</div>;
				}
			`;

			await runDebugTest(inputCode, expectedOutput, "Component.js");
		});

		it("injects names for useSignal calls", async () => {
			const inputCode = `
				function MyComponent() {
					const count = useSignal(0);
					const message = useSignal("hello");
					return <div>{count.value} {message.value}</div>;
				}
			`;

			const expectedOutput = `
				function MyComponent() {
					const count = useSignal(0, {
						name: "count (Component.js:3)",
					});
					const message = useSignal("hello", {
						name: "message (Component.js:4)",
					});
					return <div>{count.value} {message.value}</div>;
				}
			`;

			await runDebugTest(inputCode, expectedOutput, "Component.js");
		});

		it("doesn't inject names when already provided", async () => {
			const inputCode = `
				function MyComponent() {
					const count = signal(0, { name: "myCounter" });
					const data = useSignal(null, { name: "userData", watched: () => {} });
					const total = computed(() => 1, { ["name"]: "total" });
					return <div>{count.value}</div>;
				}
			`;

			const expectedOutput = `
				function MyComponent() {
					const count = signal(0, {
						name: "myCounter",
					});
					const data = useSignal(null, {
						name: "userData",
						watched: () => {},
					});
					const total = computed(() => 1, {
						["name"]: "total",
					});
					return <div>{count.value}</div>;
				}
			`;

			await runDebugTest(inputCode, expectedOutput, "Component.js");
		});

		it("handles signals with no initial value", async () => {
			const inputCode = `
				function MyComponent() {
					const count = useSignal();
					return <div>{count.value}</div>;
				}
			`;

			const expectedOutput = `
				function MyComponent() {
					const count = useSignal(void 0, {
						name: "count (Component.js:3)",
					});
					return <div>{count.value}</div>;
				}
			`;

			await runDebugTest(inputCode, expectedOutput, "Component.js");
		});

		it("derives names from surrounding syntax", () => {
			const inputCode = [
				"class Store {",
				"  count = signal(0);",
				"  #selected = signal(false);",
				"  constructor() {",
				'    this.status = signal("idle");',
				'    this["message"] = computed(() => "");',
				"  }",
				"  load() {",
				"    return computed(() => this.status.value);",
				"  }",
				"}",
				"const model = {",
				"  enabled: signal(true),",
				'  "label": computed(() => "label"),',
				'  0: signal("zero"),',
				"};",
				"function createVisible() {",
				"  return signal(true);",
				"}",
				"consume(signal(false));",
				"const createSelected = () => signal(true);",
				"const rows = values.map(() => signal(0));",
				'const key = "dynamic";',
				"const dynamic = {[key]: computed(() => key)};",
				"const options = getOptions();",
				"const preserved = signal(0, options);",
				"const spread = signal(0, {...options});",
				"[first] = [signal(0)];",
				"effect(() => {});",
				"useSignalEffect(() => {});",
				'effect(() => {}, {name: "manual"});',
			].join("\n");

			const output = transformCode(inputCode, DEBUG_OPTIONS, "Models.js");

			for (const expectedName of [
				"count (Models.js:2)",
				"#selected (Models.js:3)",
				"status (Models.js:5)",
				"message (Models.js:6)",
				"load (Models.js:9)",
				"enabled (Models.js:13)",
				"label (Models.js:14)",
				"0 (Models.js:15)",
				"createVisible (Models.js:18)",
				"Models.js:20",
				"createSelected (Models.js:21)",
				"Models.js:22",
				"Models.js:24",
				"Models.js:28",
				"Models.js:29",
				"Models.js:30",
			]) {
				expect(output).toContain(`name: "${expectedName}"`);
			}
			expect(output).toContain("const preserved = signal(0, options);");
			expect(output).not.toContain("preserved (Models.js:26)");
			expect(output).not.toContain("spread (Models.js:27)");
			expect(output).toContain('name: "manual"');
		});

		it("preserves calls with spread arguments", () => {
			const input =
				'const empty = signal(...[]); const value = signal(...[1]); const options = signal(...[], {}); const second = signal(1, ...[]); const full = signal(...[1, { name: "custom" }]);';
			const output = transformCode(input, DEBUG_OPTIONS);
			const calls = new Function(
				"signal",
				`${output}; return [empty, value, options, second, full];`
			)((...args: unknown[]) => args);
			expect(calls).toEqual([[], [1], [{}], [1], [1, { name: "custom" }]]);
		});

		it("preserves name getters in literal options", () => {
			const input = [
				"let reads = 0;",
				"const key = 'name';",
				"const first = signal(0, { get name() { reads++; return 'custom'; } });",
				"const second = signal(0, { get [key]() { reads++; return 'computed'; } });",
				"const third = signal(0, { get other() { return 1; } });",
				"const fourth = signal(0, { get ['name']() { reads++; return 'literal'; } });",
			].join("\n");
			const output = transformCode(input, DEBUG_OPTIONS);
			const [names, reads] = new Function(
				"signal",
				output + "; return [[first, second, third, fourth], reads];"
			)((_value: unknown, options: { name: string }) => options.name);
			expect(names).toEqual(["custom", "computed", "third", "literal"]);
			expect(reads).toBe(3);
		});

		it("preserves signal values and names at runtime", () => {
			const input =
				"const empty = signal(...[]); const named = signal(1, { get name() { return 'custom'; } });";
			const output = transformCode(input, DEBUG_OPTIONS);
			const [empty, named] = new Function(
				"signal",
				`${output}; return [empty, named];`
			)(signal);
			expect([empty.value, named.value, named.name]).toEqual([
				undefined,
				1,
				"custom",
			]);
		});

		it("preserves empty signal values when undefined is shadowed", () => {
			const output = transformCode(
				"function create(undefined) { const value = signal(); return value; }",
				DEBUG_OPTIONS
			);
			const create = new Function("signal", `${output}; return create;`)(
				signal
			);
			expect(create(123).value).toBeUndefined();
			expect(create(123).name).toBe("value");
		});
	});
});
