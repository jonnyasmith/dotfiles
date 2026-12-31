import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Tells Over9k's sidebar in Herdr which model, effort and context this omp session
// is on. Over9k reads ~/.cache/over9k/agents/<terminal>.json for any agent it has
// no script of its own for. The context percent counts towards the point where omp
// compacts (compaction.modelThresholds, else compaction.thresholdTokens/Percent),
// not the model's whole window, as Over9k's Claude rows do here.

const TICK_MS = 2_000;
const terminal = process.env.HC_TERMINAL_ID;
const dir = join(homedir(), ".cache", "over9k", "agents");

type Limit = (ctx: ExtensionContext, window: number) => number;

/** What omp's /model picker shows as "Compacts at". An internal: if an update moves it, use the window. */
async function loadLimit(): Promise<Limit> {
	try {
		const { settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
		const { describeModelCompactionPoint } = await import(
			"@oh-my-pi/pi-coding-agent/session/model-compaction-threshold"
		);
		return (ctx, window) => {
			try {
				return (ctx.model && describeModelCompactionPoint(settings, ctx.model).tokens) || window;
			} catch {
				return window;
			}
		};
	} catch {
		return (_ctx, window) => window;
	}
}

/** When the session last got a reply (seconds), so a resumed one shows its real age. */
function lastReply(ctx: ExtensionContext): number | null {
	try {
		const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
		const at = entry ? Date.parse(entry.timestamp) : Number.NaN;
		return Number.isFinite(at) ? Math.floor(at / 1000) : null;
	} catch {
		return null;
	}
}

export default async function (pi: ExtensionAPI) {
	if (!terminal || !/^\w+$/.test(terminal)) return;
	pi.setLabel("over9k-info");

	const file = join(dir, `${terminal}.json`);
	const limitFor = await loadLimit();
	let main = false;
	let saved = "";
	let lastAt: number | null = null;

	const publish = (ctx: ExtensionContext) => {
		try {
			const model = ctx.model;
			if (!model) return;
			const usage = ctx.getContextUsage();
			const window = usage?.contextWindow || model.contextWindow || 0;
			const limit = window > 0 ? limitFor(ctx, window) : 0;
			const level = pi.getThinkingLevel();
			const text = JSON.stringify({
				model: (model.name ?? model.id).replace(/^Claude /, ""),
				id: model.id,
				effort: level && level !== "off" && level !== "inherit" ? level : null,
				context: limit > 0 ? Math.min(100, Math.round(((usage?.tokens ?? 0) / limit) * 100)) : 0,
				lastAt,
			});
			if (text === saved) return;
			mkdirSync(dir, { recursive: true });
			const tmp = `${file}.${process.pid}`;
			writeFileSync(tmp, text);
			renameSync(tmp, file);
			saved = text;
		} catch {
			// Only a sidebar line: never disturb the session over it.
		}
	};

	pi.on("session_start", (_event, ctx) => {
		// Subagents and headless runs share the terminal: only its own session reports.
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		main = true;
		lastAt = lastReply(ctx);
		publish(ctx);
		// Polling also catches model switches, compaction and settings changes.
		ctx.setInterval(() => publish(ctx), TICK_MS);
	});
	pi.on("session_switch", (_event, ctx) => {
		if (!main) return;
		lastAt = lastReply(ctx);
		publish(ctx);
	});
	pi.on("agent_end", (_event, ctx) => {
		if (!main) return;
		lastAt = Math.floor(Date.now() / 1000);
		publish(ctx);
	});
	pi.on("session_shutdown", () => {
		if (!main) return;
		saved = "";
		rmSync(file, { force: true });
	});
}
