/**
 * Regression suite for the outbound /v1/generate message contract.
 *
 * These tests express the gateway's rule independently of the extension's
 * implementation: every tool-call of an assistant turn must be answered
 * inside the single `role:"tool"` message immediately following it, and
 * tool-result images (which have no tool-result output form) follow that
 * message. They characterize behavior the pre-refactor and post-refactor
 * converters must both exhibit, so they can be run against either.
 *
 * The suite is self-contained (no imports beyond the conversion entry point
 * and the registration used by the end-to-end case) so it can pin behavior
 * on a branch whose implementation does not yet have a wire-contract module.
 */
import { afterEach, mock, test } from "bun:test";
import assert from "node:assert/strict";
import registerCommandCode, { convertMessages } from "../index.ts";

const realFetch = globalThis.fetch;
let provider;

registerCommandCode({
	registerProvider(_name, config) {
		provider = config;
	},
	on() {},
	pi: { getAgentDir: () => "/nonexistent" },
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

const image = (data, mimeType = "image/png") => ({ type: "image", data, mimeType });
const dataUrl = (data, mimeType = "image/png") => `data:${mimeType};base64,${data}`;

// The gateway's pairing rule, stated once and applied to every fixture.
function wireViolations(messages) {
	const problems = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.content.length === 0) problems.push(`messages[${i}].${message.role}: empty content`);
		if (message.role !== "assistant") continue;
		const callIds = message.content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
		if (callIds.length === 0) continue;
		const next = messages[i + 1];
		if (next?.role !== "tool") {
			problems.push(`messages[${i}]: ${callIds.length} tool call(s) with no adjacent tool message`);
			continue;
		}
		const resultIds = next.content.map((p) => p.toolCallId);
		for (const id of callIds) {
			if (!resultIds.includes(id)) problems.push(`tool result missing for tool call ${id}`);
		}
		for (const id of resultIds) {
			if (!callIds.includes(id)) problems.push(`tool result for unknown tool call ${id}`);
		}
	}
	return problems;
}

function assertWireValid(messages, label) {
	assert.deepEqual(wireViolations(messages), [], `${label}: ${JSON.stringify(messages)}`);
}

const model = {
	id: "deepseek/deepseek-v4-flash",
	name: "DeepSeek V4 Flash",
	api: "commandcode-generate",
	provider: "commandcode-alpha",
	reasoning: true,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 64_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

// ---- Conversion shape -------------------------------------------------------

test("wire shape: text, reasoning, calls and results map to ModelMessage parts", () => {
	const out = convertMessages([
		{ role: "user", content: "hi" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "why" },
				{ type: "text", text: "calling" },
				{ type: "toolCall", id: "c1", name: "view_image", arguments: { p: "x.png" } },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
	]);
	assert.deepEqual(out, [
		{ role: "user", content: [{ type: "text", text: "hi" }] },
		{
			role: "assistant",
			content: [
				{ type: "reasoning", text: "why" },
				{ type: "text", text: "calling" },
				{ type: "tool-call", toolCallId: "c1", toolName: "view_image", input: { p: "x.png" } },
			],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c1",
					toolName: "view_image",
					output: { type: "text", value: "ok" },
				},
			],
		},
	]);
});

test("wire shape: empty assistant text and reasoning are dropped, calls kept", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "" },
				{ type: "text", text: "" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "boom" }] },
	]);
	assert.deepEqual(out[1].content, [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} }]);
	assert.deepEqual(out[2].content[0].output, { type: "error-text", value: "boom" });
	assertWireValid(out, "shape");
});

test("wire shape: developer turns go out as user turns in place", () => {
	const out = convertMessages([
		{ role: "user", content: "hi" },
		{ role: "assistant", content: [{ type: "text", text: "hello" }] },
		{ role: "developer", content: [{ type: "text", text: "continue" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "user"],
	);
	assert.deepEqual(out[2].content, [{ type: "text", text: "continue" }]);
});

// ---- Tool-result grouping ---------------------------------------------------

test("wire grouping: parallel calls are answered in one adjacent tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
				{ type: "toolCall", id: "c3", name: "grep", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "a" }] },
		{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "b" }] },
		{ role: "toolResult", toolCallId: "c3", isError: false, content: [{ type: "text", text: "c" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2", "c3"],
	);
	assertWireValid(out, "parallel calls");
});

test("wire grouping: an image on the last result follows the complete tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
				{ type: "toolCall", id: "c2", name: "view_image", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
		{
			role: "toolResult",
			toolCallId: "c2",
			isError: false,
			content: [{ type: "text", text: "img" }, image("BB==")],
		},
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [{ type: "image", image: dataUrl("BB=="), mediaType: "image/png" }]);
	assertWireValid(out, "last result image");
});

test("wire grouping: an image on an earlier result must not split the tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
				{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
			],
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			isError: false,
			content: [{ type: "text", text: "img" }, image("AA==")],
		},
		{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "ok" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [{ type: "image", image: dataUrl("AA=="), mediaType: "image/png" }]);
	assertWireValid(out, "earlier result image");
});

test("wire grouping text-only: an earlier image keeps the placeholders after the tool message", () => {
	const out = convertMessages(
		[
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
					{ type: "toolCall", id: "c2", name: "view_image", arguments: {} },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				isError: false,
				content: [{ type: "text", text: "old" }, image("AA==")],
			},
			{
				role: "toolResult",
				toolCallId: "c2",
				isError: false,
				content: [{ type: "text", text: "new" }, image("BB==")],
			},
		],
		true,
	);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [
		{ type: "text", text: "[image omitted: the active model is text-only]" },
		{ type: "text", text: `<attached_image index="0" mediaType="image/png" />` },
	]);
	assertWireValid(out, "text-only earlier image");
});

test("wire grouping text-only: a lone last image becomes a placeholder after the tool message", () => {
	const out = convertMessages(
		[
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "view_image", arguments: {} }] },
			{
				role: "toolResult",
				toolCallId: "c1",
				isError: false,
				content: [{ type: "text", text: "img" }, image("AA==")],
			},
		],
		true,
	);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(out[3].content, [
		{ type: "text", text: `<attached_image index="0" mediaType="image/png" />` },
	]);
	assertWireValid(out, "text-only last image");
});

// ---- Generated histories ----------------------------------------------------

test("wire grouping: generated conversations are always wire-valid", () => {
	let seed = 0x51a7e;
	const rand = () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
	let callSeq = 0;
	const history = () => {
		const messages = [];
		const count = 1 + Math.floor(rand() * 6);
		for (let m = 0; m < count; m++) {
			if (rand() < 0.35) {
				const role = rand() < 0.2 ? "developer" : "user";
				if (rand() < 0.5) {
					messages.push({ role, content: `prompt ${m}` });
					continue;
				}
				const content = [{ type: "text", text: `prompt ${m}` }];
				if (rand() < 0.4) content.push(image("AA=="));
				messages.push({ role, content });
				continue;
			}
			const content = [];
			if (rand() < 0.5) content.push({ type: "thinking", thinking: "hmm" });
			if (rand() < 0.7) content.push({ type: "text", text: `reply ${m}` });
			const results = [];
			const calls = Math.floor(rand() * 3);
			for (let c = 0; c < calls; c++) {
				const id = `c${callSeq++}`;
				content.push({ type: "toolCall", id, name: "tool", arguments: { n: c } });
				const blocks = [{ type: "text", text: `result ${c}` }];
				if (rand() < 0.4) blocks.push(image("AA=="));
				if (rand() < 0.15) blocks.push(image("BB==", "image/jpeg"));
				results.push({ role: "toolResult", toolCallId: id, isError: rand() < 0.1, content: blocks });
			}
			if (content.length === 0) content.push({ type: "text", text: `reply ${m}` });
			messages.push({ role: "assistant", content });
			messages.push(...results);
		}
		return messages;
	};

	for (let iteration = 0; iteration < 250; iteration++) {
		const messages = history();
		for (const textOnly of [false, true]) {
			const converted = convertMessages(messages, textOnly);
			assertWireValid(converted, `iteration ${iteration} textOnly=${textOnly}`);
			for (let i = 0; i < converted.length; i++) {
				if (converted[i].role !== "assistant") continue;
				const calls = converted[i].content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
				if (calls.length === 0) continue;
				assert.deepEqual(
					converted[i + 1].content.map((p) => p.toolCallId),
					calls,
					`iteration ${iteration}: every call answered in order`,
				);
			}
		}
	}
});

// ---- End to end: the request body carries the grouped shape ----------------

test("request body: a turn with an image result and a later call is wire-valid", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return new Response('{"type":"finish","finishReason":"stop"}', {
			status: 200,
			headers: { "content-type": "application/x-ndjson" },
		});
	});
	await (async () => {
		for await (const _event of provider.streamSimple(
			{ ...model, input: ["text", "image"] },
			{
				systemPrompt: "",
				tools: [],
				messages: [
					{ role: "user", content: "go" },
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
							{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
						],
					},
					{
						role: "toolResult",
						toolCallId: "c1",
						isError: false,
						content: [{ type: "text", text: "img" }, image("AA==")],
					},
					{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "ok" }] },
				],
			},
			{ apiKey: "user_test" },
		)) {
			// drain
		}
	})();
	assert.deepEqual(Object.keys(body).sort(), [
		"config",
		"memory",
		"params",
		"permissionMode",
		"skills",
		"taste",
		"threadId",
	]);
	assert.deepEqual(
		body.params.messages.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assertWireValid(body.params.messages, "request body");
});
