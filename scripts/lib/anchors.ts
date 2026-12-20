import type { NormalizedToken } from "./tokenize.ts";

/**
 * Normalized-token fingerprint of a named function, so a minifier rename
 * (identifier -> different identifier) compares identical while a body
 * change still differs. Raw-source comparison false-positives on every
 * release where the bundler re-assigns names.
 */
export function functionNorm(tokens: NormalizedToken[], name: string): string | null {
	for (let i = 0; i < tokens.length - 2; i++) {
		if (tokens[i].raw !== "function" || tokens[i + 1]?.raw !== name) continue;
		let depth = 0;
		let start = -1;
		for (let j = i + 2; j < tokens.length; j++) {
			const token = tokens[j];
			if (token.kind !== "punct") continue;
			if (token.raw === "{") {
				if (start < 0) start = j;
				depth++;
			} else if (token.raw === "}") {
				depth--;
				if (start >= 0 && depth === 0) {
					return tokens
						.slice(i, j + 1)
						.map((token) => token.norm)
						.join(" ");
				}
			}
		}
	}
	return null;
}

export function keysInWindow(source: string, anchors: string[], before: number, after: number): Set<string> {
	const index = anchors.reduce((found, anchor) => (found < 0 ? source.indexOf(anchor) : found), -1);
	if (index < 0) return new Set();
	const window = source.slice(Math.max(0, index - before), index + after);
	const keys = new Set<string>();
	for (const match of window.matchAll(/[,{]\s*([A-Za-z_$][\w$]*)\s*:/g)) keys.add(match[1]);
	return keys;
}
