import { describe, expect, test } from "bun:test";
import { TemplateError, fillTemplate } from "./e2e/harness/mock-model";

const reminderBlock = {
	type: "text",
	text: "<system-reminder>\nKeep the user updated {not json}.\n</system-reminder>",
};

const toolResult = (id: string, content: string | Array<{ type: string; text: string }>) => ({
	role: "user",
	content: [{ type: "tool_result", tool_use_id: id, content }],
});

describe("mock-model fillTemplate json:", () => {
	test("parses plain JSON from string and text-block tool results", () => {
		const payload = JSON.stringify({ review_session: { create_command: "imm-kernel session create" } });
		expect(fillTemplate("{{result:p4|json:review_session.create_command}}", [toolResult("p4", payload)])).toBe("imm-kernel session create");
		expect(fillTemplate("{{result:p4|json:review_session.create_command}}", [toolResult("p4", [{ type: "text", text: payload }])])).toBe("imm-kernel session create");
	});

	test("ignores trailing <system-reminder> blocks and preserves escaped quotes and braces inside JSON strings", () => {
		const payload = JSON.stringify({
			review_session: {
				create_command: "'imm-kernel' 'session' 'create' '--settings' '{\"disableAllHooks\":true}'",
			},
		});
		const messages = [toolResult("p4", [{ type: "text", text: `${payload}\n` }, reminderBlock])];
		expect(fillTemplate("{{result:p4|json:review_session.create_command}}", messages)).toBe("'imm-kernel' 'session' 'create' '--settings' '{\"disableAllHooks\":true}'");
	});

	test("skips a non-JSON prefix containing braces and ignores trailing text", () => {
		const raw = "log {prefix}\n{\"review_session\":{\"await_command\":\"wait <handle>\"}}\ntrailing {note}";
		expect(fillTemplate("{{result:p4|json:review_session.await_command}}", [toolResult("p4", raw)])).toBe("wait <handle>");
	});

	test("supports |with: substitution when both tool results include trailing <system-reminder> blocks", () => {
		const p4 = JSON.stringify({ review_session: { await_command: "imm-kernel session await <handle>" } });
		const p5 = JSON.stringify({ handle: "pane-42" });
		const messages = [
			toolResult("p4", [{ type: "text", text: p4 }, reminderBlock]),
			toolResult("p5", [{ type: "text", text: p5 }, reminderBlock]),
		];
		expect(fillTemplate("{{result:p4|json:review_session.await_command|with:<handle>=result:p5|json:handle}}", messages)).toBe("imm-kernel session await pane-42");
	});

	test("throws TemplateError for absent, invalid, or truncated JSON and for missing paths", () => {
		for (const bad of ["plain text without json", "{not json}", "{\"review_session\":{\"create_command\":\"unterminated"]) {
			expect(() => fillTemplate("{{result:p4|json:review_session.create_command}}", [toolResult("p4", bad)])).toThrow(TemplateError);
			expect(() => fillTemplate("{{result:p4|json:review_session.create_command}}", [toolResult("p4", bad)])).toThrow("is not JSON");
		}
		const messages = [toolResult("p4", JSON.stringify({ ok: true }))];
		expect(() => fillTemplate("{{result:p4|json:review_session.create_command}}", messages)).toThrow(TemplateError);
		expect(() => fillTemplate("{{result:p4|json:review_session.create_command}}", messages)).toThrow("path not found");
	});
});
