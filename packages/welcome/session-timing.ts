// Extension runtimes are replaced on /new, /resume, /fork, and /reload.
// Keep the monotonic start time across those runtime replacements.
const replacementTimingKey = Symbol.for("pi.welcome.sessionReplacementTiming");
type SessionReason = "startup" | "reload" | "new" | "resume" | "fork";
type ReplacementTiming = { reason: Exclude<SessionReason, "startup">; startedAt: number };
const timingStore = globalThis as typeof globalThis & { [replacementTimingKey]?: ReplacementTiming };

export function recordSessionReplacement(reason: Exclude<SessionReason, "startup"> | "quit", now = performance.now()): void {
	if (reason === "quit") delete timingStore[replacementTimingKey];
	else timingStore[replacementTimingKey] = { reason, startedAt: now };
}

export function sessionReadyMs(reason: SessionReason, now = performance.now(), uptimeMs = process.uptime() * 1000): number | null {
	const replacement = timingStore[replacementTimingKey];
	delete timingStore[replacementTimingKey];
	if (reason === "startup") return uptimeMs;
	if (!replacement || replacement.reason !== reason) return null;
	return Math.max(0, now - replacement.startedAt);
}
