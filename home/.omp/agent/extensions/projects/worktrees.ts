import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ProjectStore, Thread } from "./store";

// Removes working copies that hold nothing git does not have, and puts them back.

/** Ignored files a build or install makes again. Anything else ignored keeps its copy. */
const REBUILT = new Set(["node_modules", "dist", "build", "target", ".next", ".turbo", ".cache", ".venv", "__pycache__", ".pytest_cache", ".DS_Store"]);
const GIT_TIMEOUT_MS = 600_000;

/** Enough to check a removed copy out again. */
export interface PurgedCopy {
	repository: string;
	worktree: string;
	branch?: string;
	commit: string;
}

export interface Copy {
	thread: string;
	worktree: string;
	kilobytes: number;
	/** Why it stays; without one it can go. */
	keep?: string;
	source?: PurgedCopy;
}

export function sizeText(kilobytes: number): string {
	return kilobytes >= 1024 * 1024 ? `${(kilobytes / 1024 / 1024).toFixed(1)} GB` : `${Math.ceil(kilobytes / 1024)} MB`;
}

export class Worktrees {
	constructor(
		readonly pi: ExtensionAPI,
		readonly store: ProjectStore,
		readonly isLive: (terminal: string | undefined) => Promise<boolean>,
	) {}

	/** Every folder below the project's worktrees, with whether it can go. */
	async survey(slug: string): Promise<Copy[]> {
		const root = path.join(this.store.dir(slug), "worktrees");
		const folders = (dir: string) =>
			fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name) : [];
		const busy = await this.#busyText();
		const copies: Copy[] = [];
		for (const thread of folders(root)) {
			for (const name of folders(path.join(root, thread))) {
				const worktree = path.join(root, thread, name);
				const used = await this.pi.exec("du", ["-sk", worktree], { timeout: GIT_TIMEOUT_MS });
				const kilobytes = Number.parseInt(used.stdout, 10) || 0;
				copies.push({ thread, worktree, kilobytes, ...(await this.#judge(slug, thread, worktree, busy)) });
			}
		}
		return copies;
	}

	/** Looks again before removing: a thread may have started since the survey. */
	async remove(slug: string, copy: Copy): Promise<string | undefined> {
		const { keep, source } = await this.#judge(slug, copy.thread, copy.worktree, await this.#busyText());
		if (keep || !source) return keep;
		const purged = this.store.thread(slug, copy.thread)?.purged ?? [];
		// Recorded first, so that a copy is never gone without a way back.
		this.store.patchThread(slug, copy.thread, { purged: [...purged.filter(item => item.worktree !== copy.worktree), source] });
		// Without --force git itself refuses a copy with changes.
		const removed = await this.pi.exec("git", ["-C", source.repository, "worktree", "remove", copy.worktree], { timeout: GIT_TIMEOUT_MS });
		if (removed.code === 0) return undefined;
		return removed.stderr.trim() || "git could not remove it";
	}

	/** Puts back the copies a purge took from a thread. */
	async restore(slug: string, thread: Thread): Promise<void> {
		for (const { repository, worktree, branch, commit } of thread.purged ?? []) {
			if (fs.existsSync(path.join(worktree, ".git"))) continue;
			const target = branch ? [worktree, branch] : ["--detach", worktree, commit];
			const added = await this.pi.exec("git", ["-C", repository, "worktree", "add", ...target], { timeout: GIT_TIMEOUT_MS });
			if (added.code !== 0) throw new Error(`Its working copy could not be put back: ${added.stderr.trim()}`);
		}
		if (thread.purged) this.store.patchThread(slug, thread.id, { purged: undefined });
	}

	/** Folders and command lines of everything running, to spot a server using a copy. */
	async #busyText(): Promise<string> {
		const commands = await this.pi.exec("ps", ["-axww", "-o", "command="]);
		if (commands.code !== 0) throw new Error("Could not list what is running, so nothing was removed.");
		if (!fs.existsSync("/proc/self/cwd")) {
			const open = await this.pi.exec("lsof", ["-a", "-d", "cwd", "-Fn"], { timeout: 60_000 });
			if (!open.stdout) throw new Error("Could not see which folders are in use, so nothing was removed.");
			return `${commands.stdout}\n${open.stdout}\n`;
		}
		const cwds = fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(pid => {
			try {
				return fs.readlinkSync(`/proc/${pid}/cwd`);
			} catch {
				return ""; // Ended meanwhile, or another user's.
			}
		});
		return `${commands.stdout}\n${cwds.join("\n")}\n`;
	}

	async #judge(slug: string, id: string, worktree: string, busy: string): Promise<{ keep?: string; source?: PurgedCopy }> {
		const git = async (...args: string[]) => {
			const { code, stdout } = await this.pi.exec("git", ["-C", worktree, ...args], { timeout: GIT_TIMEOUT_MS });
			return code === 0 ? stdout : undefined;
		};
		const thread = this.store.thread(slug, id);
		if (!thread) return { keep: "no thread on record" };
		if (thread.state === "working" || (await this.isLive(thread.terminal))) return { keep: "its thread is open" };
		if (thread.waitingOn?.length) return { keep: "its thread is waiting to continue" };
		if (!fs.existsSync(path.join(worktree, ".git"))) return { keep: "not a git copy" };
		const used = [worktree, fs.realpathSync(worktree)].some(folder => new RegExp(`${RegExp.escape(folder)}(?![\\w.-])`).test(busy));
		if (used) return { keep: "a running program uses it" };
		const status = await git("status", "--porcelain", "--ignored", "-z");
		const commit = (await git("rev-parse", "HEAD"))?.trim();
		const common = (await git("rev-parse", "--path-format=absolute", "--git-common-dir"))?.trim();
		if (status === undefined || !commit || !common) return { keep: "git cannot read it" };
		const entries = status.split("\0").filter(Boolean);
		if (entries.some(entry => !entry.startsWith("!! "))) return { keep: "uncommitted changes" };
		const precious = entries.map(entry => entry.slice(3).replace(/\/$/, "")).filter(file => !REBUILT.has(path.basename(file)));
		if (precious.length > 0) return { keep: `files git ignores: ${precious.slice(0, 3).join(", ")}` };
		const branch = (await git("branch", "--show-current"))?.trim() || undefined;
		if (!branch && !(await git("for-each-ref", "--contains", commit, "--count=1"))?.trim()) return { keep: "commits on no branch" };
		return { source: { repository: common, worktree, branch, commit } };
	}
}
