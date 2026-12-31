import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Threads run as terminals of herdr-core, driven through its `hc` CLI.

export const TEMPLATE = "project-thread";
/** `hc run` waits up to 60 s for omp to be ready before it types the brief. */
const RUN_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 20_000;
/** A send waits for a person's unfinished draft, 60 s at most. */
const SEND_TIMEOUT_MS = 75_000;

export interface Launch {
	cwd: string;
	labels: Record<string, string>;
	text: string;
}

export class Hc {
	constructor(readonly pi: ExtensionAPI) {}

	async #call(args: string[], timeout = CALL_TIMEOUT_MS): Promise<{ code: number; stdout: string; stderr: string }> {
		// Without a caller, hc neither ties threads to this terminal's life nor tells
		// them to answer it: reports travel through the project files instead.
		return this.pi.exec("env", ["-u", "HC_TERMINAL_ID", "hc", ...args], { timeout });
	}

	async #json(args: string[], timeout?: number): Promise<any> {
		const { code, stdout, stderr } = await this.#call(args, timeout);
		if (code === 0) return JSON.parse(stdout);
		let reason = stderr.trim() || `hc ${args[0]} exited with ${code}`;
		try {
			const { message, hint } = JSON.parse(stderr).error;
			reason = [message, hint].filter(Boolean).join("; ");
		} catch {
			// Not hc's own error format, e.g. hc is not installed: show it as it is.
		}
		throw new Error(reason);
	}

	/** Terminals finish when their omp exits, so a live one always has a thread to talk to. */
	async isLive(address: string | undefined): Promise<boolean> {
		if (!address) return false;
		const { code, stdout, stderr } = await this.#call(["get", address, "--json"]);
		if (code === 3) return false;
		if (code !== 0) throw new Error(stderr.trim() || `hc get exited with ${code}`);
		return JSON.parse(stdout).state === "live";
	}

	/** Herdr space of this session, so threads open as tabs beside it. */
	async space(): Promise<string | undefined> {
		const own = process.env.HC_TERMINAL_ID;
		if (!own) return undefined;
		return (await this.#json(["get", own, "--json"])).labels?.["herdr.space"];
	}

	/** Names the project this terminal coordinates, so Herdr's sidebar lists its threads under it. */
	async markCoordinator(slug: string | undefined): Promise<void> {
		const own = process.env.HC_TERMINAL_ID;
		if (!own) return;
		try {
			await this.#call(["label", own, `project.coordinator=${slug ?? ""}`]);
		} catch {
			// Only a sidebar label: the project works without it.
		}
	}

	/** Starts omp from the template and types `text` into it. */
	async launch({ cwd, labels, text }: Launch): Promise<{ address: string; problem?: string }> {
		const flags = Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
		const run = await this.#json(
			["run", "--bg", "--json", "--no-parent", "--no-notify", "--cwd", cwd, ...flags, TEMPLATE, text],
			RUN_TIMEOUT_MS,
		);
		const address: string = run.address;
		if (run.first_message?.sent) return { address };
		const screen = (await this.#call(["read", address, "--lines", "20"])).stdout.replace(/\n\s*\n+/g, "\n").trim();
		return { address, problem: `${run.first_message?.reason ?? "the message was not sent"}\n${screen.slice(-800)}` };
	}

	async send(address: string, text: string): Promise<void> {
		await this.#json(["send", "--json", address, text], SEND_TIMEOUT_MS);
	}

	/** Ends the thread's omp and its tab; the session file stays. */
	async close(address: string): Promise<void> {
		if (await this.isLive(address)) await this.#json(["kill", address, "--json"]);
		// Already gone is as good as removed.
		await this.#call(["rm", address]);
	}
}
