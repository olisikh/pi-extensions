import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatExtensionTimingName } from "./index.ts";

const stripAnsi = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, "");

describe("extension timing name column", () => {
	test("truncates long names and keeps the timing column aligned", () => {
		const long = formatExtensionTimingName("@juicesharp/rpiv-ask-user-question");
		const short = formatExtensionTimingName("pi-subagents");
		expect(stripAnsi(long)).toBe("@juicesharp/rpiv-ask-user...");
		expect(stripAnsi(short)).toBe("pi-subagents".padEnd(28));
		expect(visibleWidth(long)).toBe(visibleWidth(short));
	});

	test("pads and truncates by terminal column width", () => {
		for (const name of ["短名字", "界".repeat(20), "a".repeat(28)]) {
			expect(visibleWidth(formatExtensionTimingName(name))).toBe(28);
		}
		expect(stripAnsi(formatExtensionTimingName("界".repeat(20))).trimEnd()).toEndWith("...");
	});
});
