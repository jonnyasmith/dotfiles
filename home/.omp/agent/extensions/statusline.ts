import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// Publishes `context` and `quota` as hook statuses. The built-in `status`
// segment in config.yml's `statusLine.leftSegments` draws them, sorted by key.

const TICK_MS = 1_000;
const REFRESH_MS = 120_000;

/** `_A` in core: 59000 -> "59K", 1048576 -> "1M". */
function compact(n: number): string {
	if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
	const trim = (v: number) => {
		const s = v.toFixed(1);
		return s.endsWith(".0") ? s.slice(0, -2) : s;
	};
	if (n < 1e4) return `${trim(n / 1000)}K`;
	if (n < 1e6) return `${Math.round(n / 1000)}K`;
	if (n < 1e7) return `${trim(n / 1e6)}M`;
	return `${Math.round(n / 1e6)}M`;
}

/** Core thresholds: percent-or-absolute, whichever trips first. */
function level(percent: number, window: number): "error" | "thinkingHigh" | "warning" | "statusLineContext" {
	const trips = (pct: number, abs: number) =>
		window > 0 ? percent >= Math.min(pct, (abs / window) * 100) : percent >= pct;
	if (trips(90, 500_000)) return "error";
	if (trips(70, 270_000)) return "thinkingHigh";
	if (trips(50, 150_000)) return "warning";
	return "statusLineContext";
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("statusline");

	let rows: Row[] = [];
	let fetchedAt = 0;
	let inflight = false;
	const shown = new Map<string, string | undefined>();

	const publish = (ctx: ExtensionContext, key: string, text: string | undefined) => {
		// Every setStatus call repaints, so skip the ones that change nothing.
		if (shown.get(key) === text) return;
		shown.set(key, text);
		ctx.ui.setStatus(key, text);
	};

	const refresh = async (ctx: ExtensionContext) => {
		if (inflight || Date.now() - fetchedAt < REFRESH_MS) return;
		inflight = true;
		try {
			const reports = await ctx.modelRegistry.authStorage.usage.reports({
				baseUrlResolver: (provider) => ctx.modelRegistry.getProviderBaseUrl(provider),
				background: true,
				signal: AbortSignal.timeout(8_000),
			});
			if (reports) rows = parse(reports);
		} catch {
			// Offline or timed out: keep the last figures until the next refresh.
		} finally {
			fetchedAt = Date.now();
			inflight = false;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		// Polling also catches model switches, compaction and branch changes.
		const tick = () => {
			void refresh(ctx);
			publish(ctx, "context", contextText(ctx));
			publish(ctx, "quota", quotaText(ctx, rows));
		};
		tick();
		ctx.setInterval(tick, TICK_MS);
	});
}

function contextText(ctx: ExtensionContext): string | undefined {
	const usage = ctx.getContextUsage();
	if (!usage) return undefined;
	const { theme } = ctx.ui;
	const percent = usage.percent;
	// Tokens used is the number you act on; the window size is a constant
	// you already know from the model name.
	const parts = [theme.fg(level(percent ?? 0, usage.contextWindow), compact(usage.tokens ?? 0))];
	if (percent !== null && percent !== undefined) parts.push(theme.fg("dim", `(${Math.round(percent)}%)`));
	const icon = theme.symbols.symbol("icon.context");
	if (icon) parts.unshift(theme.fg("statusLineContext", icon));
	return parts.join(" ");
}

// ---------------------------------------------------------------------------
// `quota`: the active provider's 5h/7d subscription windows. The built-in
// `usage` segment covers the same ground but shows countdowns, not reset
// wall-clocks.
// ---------------------------------------------------------------------------

type Window = { percent: number; resetsAt?: number; tiered: boolean };
type Row = { provider: string; fiveHour?: Window; sevenDay?: Window };

/** OpenAI retired the 5h rolling window; only the 7d budget is real there. */
const NO_FIVE_HOUR: Record<string, true> = { openai: true, "openai-codex": true };

/** Core's `r9`: usedFraction, else used/limit, else percent, else 1-remaining. */
function usedFraction(amount: Record<string, number | string | undefined> | undefined): number | undefined {
	if (!amount) return undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const used = num(amount.used);
	const limit = num(amount.limit);
	const fraction = num(amount.usedFraction);
	if (fraction !== undefined) return fraction;
	if (used !== undefined && limit !== undefined && limit > 0) return used / limit;
	if (amount.unit === "percent" && used !== undefined) return used / 100;
	const remaining = num(amount.remainingFraction);
	if (remaining !== undefined) return Math.max(0, 1 - remaining);
	return undefined;
}

function parse(reports: unknown): Row[] {
	if (!Array.isArray(reports)) return [];
	const byProvider = new Map<string, Row>();
	for (const report of reports) {
		const provider = report?.provider;
		if (typeof provider !== "string" || !Array.isArray(report.limits)) continue;
		const row: Row = byProvider.get(provider) ?? { provider };
		for (const limit of report.limits) {
			const fraction = usedFraction(limit?.amount);
			if (fraction === undefined) continue;
			const id = limit.window?.id ?? limit.scope?.windowId;
			const key = id === "5h" ? "fiveHour" : id === "7d" ? "sevenDay" : undefined;
			if (!key || (key === "fiveHour" && NO_FIVE_HOUR[provider])) continue;
			const percent = fraction * 100;
			// Providers report per-tier sub-buckets beside the account-wide window
			// (`7 days (Spark)`, `Claude 7 Day (Fable)`). The untiered one is the
			// real budget; only fall back to a tiered figure if that is all we get.
			const tiered = Boolean(limit.scope?.tier);
			const held = row[key];
			if (held && (held.tiered === tiered ? held.percent >= percent : !held.tiered)) continue;
			row[key] = { percent, resetsAt: limit.window?.resetsAt, tiered };
		}
		if (row.fiveHour || row.sevenDay) byProvider.set(provider, row);
	}
	return [...byProvider.values()];
}

/** Core's `IN5`. */
function quotaColor(percent: number): "error" | "warning" | "muted" {
	if (percent >= 80) return "error";
	if (percent >= 50) return "warning";
	return "muted";
}

/** 5h windows land today: a wall clock is more useful than a countdown. */
function resetClock(resetsAt: number | undefined): string {
	if (resetsAt === undefined || !Number.isFinite(resetsAt)) return "";
	return new Intl.DateTimeFormat(undefined, {
		hour: "numeric",
		minute: "2-digit",
		hour12: false,
	}).format(new Date(resetsAt));
}

/** Same day -> the clock is enough; otherwise name the day it lands on. */
function resetDay(resetsAt: number | undefined, now: number): string {
	if (resetsAt === undefined || !Number.isFinite(resetsAt)) return "";
	const at = new Date(resetsAt);
	const clock = resetClock(resetsAt);
	if (at.toDateString() === new Date(now).toDateString()) return clock;
	const day = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(at);
	return `${day} ${clock}`;
}

function quotaText(ctx: ExtensionContext, rows: Row[]): string | undefined {
	// Only the provider serving this session; the others are noise until you switch.
	const row = rows.find((r) => r.provider === ctx.model?.provider);
	if (!row) return undefined;
	const { theme } = ctx.ui;
	const windows: string[] = [];
	const window = (name: string, win: Window | undefined, at: string) => {
		if (!win) return;
		const pct = theme.fg(quotaColor(win.percent), `${Math.round(win.percent)}%`);
		windows.push(`${theme.fg("muted", name)} ${pct}${at ? theme.fg("dim", ` (${at})`) : ""}`);
	};
	window("5h", row.fiveHour, resetClock(row.fiveHour?.resetsAt));
	window("7d", row.sevenDay, resetDay(row.sevenDay?.resetsAt, Date.now()));
	const body = windows.join(theme.fg("dim", theme.symbols.symbol("sep.dot")));
	const icon = theme.symbols.symbol("icon.time");
	return icon ? `${theme.fg("muted", icon)} ${body}` : body;
}
