import type { JSX } from "preact";

type Style = string | JSX.CSSProperties | null | undefined;

// Match Preact's IS_NON_DIMENSIONAL rule in src/constants.js (MIT, Jason Miller).
const IS_NON_DIMENSIONAL =
	/acit|ex(?:s|g|n|p|$)|rph|grid|ows|mnc|ntw|ine[ch]|zoo|^ord|itera/i;

function setStyleProperty(
	style: CSSStyleDeclaration,
	key: string,
	value: JSX.CSSProperties[string]
) {
	const text = value == null ? "" : String(value);
	if (key[0] === "-") {
		style.setProperty(key, text);
	} else {
		(style as unknown as Record<string, string>)[key] =
			typeof value === "number" && !IS_NON_DIMENSIONAL.test(key)
				? text + "px"
				: text;
	}
}

export function updateStyle(
	style: CSSStyleDeclaration,
	value: Style,
	previous: Style
) {
	if (typeof value === "string") {
		style.cssText = value;
		return;
	}

	if (typeof previous === "string") {
		style.cssText = "";
		previous = undefined;
	} else if (previous) {
		for (const key in previous) {
			if (!value || !(key in value)) setStyleProperty(style, key, "");
		}
	}

	if (value) {
		for (const key in value) {
			if (value[key] !== previous?.[key]) {
				setStyleProperty(style, key, value[key]);
			}
		}
	}
}
