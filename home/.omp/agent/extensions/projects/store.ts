import * as fs from "node:fs";
import * as path from "node:path";
import type { PurgedCopy } from "./worktrees";

// Project state on disk, shared by separate omp processes. Nothing is cached and
// every write is an atomic rename. Threads never write project.json.
//   <root>/<slug>/project.json
//   <root>/<slug>/INSTRUCTIONS.md     standing brief, sent to every new thread
//   <root>/<slug>/memory/MEMORY.md    notes every thread starts with; only the coordinator writes it
//   <root>/<slug>/files/              deliverables that belong to no repository
//   <root>/<slug>/worktrees/<id>/     one checkout per thread and repository
//   <root>/<slug>/threads/<id>.json

export const INSTRUCTIONS_MAX = 16_000;
/** The whole of memory, as every new thread gets it. */
export const MEMORY_MAX = 12_000;
const NOTE_MAX = 300;
const STALE_MS = 12 * 60 * 60 * 1000;
/** Longest purpose: enough to tell whether a thread can take new work, not a brief. */
const PURPOSE_MAX = 200;
/** How long a blocked thread is the coordinator's to deal with before the user is shown it. */
const UNHANDLED_MS = 2 * 60_000;

export interface Project {
	slug: string;
	name: string;
	goal?: string;
	/** Directory the coordinator runs in; threads inherit it. */
	cwd: string;
	folders: string[];
	/** Coordinator session file. */
	session?: string;
	/** Model new threads run on, as `omp --model` takes it. */
	model?: string;
	/** Last run of each thread the coordinator was told about. */
	delivered?: Record<string, number>;
	maxThreads?: number;
	paused?: boolean;
	/** Its threads have a purpose; projects from before that are checked once. */
	tracked?: boolean;
	archived?: boolean;
	createdAt: number;
}

export type Reported = "review" | "blocked" | "waiting" | "done";
/** "planned": on the list, never started. */
export type ThreadState = "planned" | "working" | "idle" | "failed" | "resolved" | Reported;

export interface Thread {
	id: string;
	title: string;
	state: ThreadState;
	/** What the thread last said about itself; outlives the run that said it. */
	reported?: Reported;
	/** What it is for, in a line. */
	purpose?: string;
	/** Threads that have to deliver before it goes on. Only the coordinator changes it. */
	waitingOn?: string[];
	/** What the user has to do for it. */
	needsUser?: string;
	/** When the coordinator last decided about it. */
	decidedAt?: number;
	/** It cannot go on by itself and the coordinator has to decide; asked once more, then the user is told. */
	undecided?: { at: number; asked?: boolean };
	/** The user talks to it directly, so its tab is theirs to close. */
	kept?: boolean;
	summary?: string;
	link?: string;
	/** Closing words of the last run. */
	result?: string;
	/** Counts runs, so that each result reaches the coordinator once. */
	run?: number;
	model?: string;
	/** omp session id. Threads from before herdr get one when next messaged. */
	session?: string;
	/** Transcript the session starts from; cleared once it has. */
	fork?: string;
	/** Unset until it first starts, so that a worktree begins from the work it waited for. */
	cwd?: string;
	/** Working copies /project purge removed; put back when it is next messaged. */
	purged?: PurgedCopy[];
	/** Where it was asked to work. */
	folder?: string;
	/** herdr-core terminal; it may have ended since. */
	terminal?: string;
	/** Process running the thread, to tell "working" from "died mid-run". */
	pid?: number;
	createdAt: number;
	updatedAt: number;
}

export const GROUPS = ["Needs you", "Working", "Waiting", "Stopped", "Retired"] as const;
export type Group = (typeof GROUPS)[number];

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function writeAtomic(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	fs.writeFileSync(temp, content);
	fs.renameSync(temp, file);
}

function readText(file: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

export function pidAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function slugify(name: string): string {
	return name
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/, "");
}

/** herdr's sidebar follows the same rules for "Needs you": THREAD_STATES in the over9k mod. */
export function groupOf(thread: Thread, now = Date.now()): Group {
	if (thread.state === "working") return "Working";
	if (thread.state === "resolved") return "Retired";
	if (thread.needsUser || thread.state === "failed") return "Needs you";
	if (thread.waitingOn?.length) return "Waiting";
	// Nobody dealt with it, for instance because the coordinator is closed.
	if (thread.state === "blocked" && now - thread.updatedAt > UNHANDLED_MS) return "Needs you";
	return "Stopped";
}

export function purposeLine(text: string): string {
	const short = text.replace(/\s+/g, " ").trim();
	if (short.length > 0 && short.length <= PURPOSE_MAX) return short;
	throw new Error(`purpose has ${short.length} characters; it takes 1 to ${PURPOSE_MAX}. Say what the thread is for, not what to do.`);
}

export class ProjectStore {
	constructor(readonly root: string) {}

	dir(slug: string): string {
		return path.join(this.root, slug);
	}

	instructionsFile(slug: string): string {
		return path.join(this.dir(slug), "INSTRUCTIONS.md");
	}

	memoryDir(slug: string): string {
		return path.join(this.dir(slug), "memory");
	}

	memoryFile(slug: string): string {
		return path.join(this.memoryDir(slug), "MEMORY.md");
	}

	create(name: string, cwd: string): Project {
		const slug = slugify(name);
		if (!slug) throw new Error("A project name needs at least one letter or digit.");
		if (fs.existsSync(this.dir(slug))) throw new Error(`Project "${slug}" already exists.`);
		const project: Project = { slug, name: name.trim(), cwd, folders: [], tracked: true, createdAt: Date.now() };
		for (const sub of ["memory", "files", "threads"]) {
			fs.mkdirSync(path.join(this.dir(slug), sub), { recursive: true });
		}
		writeAtomic(this.instructionsFile(slug), "");
		writeAtomic(this.memoryFile(slug), "");
		this.save(project);
		return project;
	}

	save(project: Project): void {
		writeAtomic(path.join(this.dir(project.slug), "project.json"), `${JSON.stringify(project, null, "\t")}\n`);
	}

	get(slug: string): Project | undefined {
		// Slugs also arrive from typed command arguments; never leave the root.
		if (slug !== slugify(slug)) return undefined;
		return readJson<Project>(path.join(this.dir(slug), "project.json"));
	}

	/** Re-reads before writing, so a change made by another session is not undone. */
	update(slug: string, patch: Partial<Project>): Project {
		const current = this.get(slug);
		if (!current) throw new Error(`Project "${slug}" no longer exists.`);
		const next = { ...current, ...patch };
		this.save(next);
		return next;
	}

	list(): Project[] {
		if (!fs.existsSync(this.root)) return [];
		return fs
			.readdirSync(this.root)
			.map(slug => this.get(slug))
			.filter((project): project is Project => project !== undefined)
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** The thread an omp session is, if any. */
	findThread(session: string): { slug: string; id: string } | undefined {
		for (const { slug } of this.list()) {
			const thread = this.threads(slug).find(item => item.session === session);
			if (thread) return { slug, id: thread.id };
		}
		return undefined;
	}

	instructions(slug: string): string {
		return readText(this.instructionsFile(slug)).trim();
	}

	setInstructions(slug: string, text: string): void {
		if (text.length > INSTRUCTIONS_MAX) {
			throw new Error(`Instructions are ${text.length} characters; the limit is ${INSTRUCTIONS_MAX}.`);
		}
		writeAtomic(this.instructionsFile(slug), text.trim() ? `${text.trim()}\n` : "");
	}

	/** The index as injected: capped, and saying so when it was cut. */
	memory(slug: string): string {
		const text = readText(this.memoryFile(slug)).trim();
		if (text.length <= MEMORY_MAX) return text;
		return `${text.slice(0, MEMORY_MAX)}\n[cut: read ${this.memoryFile(slug)} for the rest]`;
	}

	/** One line per note. A full memory takes no more, so that nothing is cut unseen. */
	remember(slug: string, note: string): void {
		const line = note.replace(/\s+/g, " ").trim();
		if (!line) throw new Error("Nothing to remember.");
		if (line.length > NOTE_MAX) {
			throw new Error(`The note is ${line.length} characters; the limit is ${NOTE_MAX}. Keep the fact, and put details in a project file.`);
		}
		const size = readText(this.memoryFile(slug)).trim().length + line.length + 3;
		if (size > MEMORY_MAX) {
			throw new Error(
				`Memory is full: with this note ${size} of ${MEMORY_MAX} characters. Is it worth more than what is there? Then drop notes that matter less (op \`forget\`), or merge some, and try again.`,
			);
		}
		fs.mkdirSync(this.memoryDir(slug), { recursive: true });
		fs.appendFileSync(this.memoryFile(slug), `- ${line}\n`);
	}

	/** Once, for a memory from before it had a limit: keeps a full copy and returns its path. */
	takeOversized(slug: string): string | undefined {
		const text = readText(this.memoryFile(slug));
		const copy = path.join(this.memoryDir(slug), "MEMORY.full.md");
		if (text.trim().length <= MEMORY_MAX || fs.existsSync(copy)) return undefined;
		writeAtomic(copy, text);
		return copy;
	}

	/** Drops the lines containing `text`; returns them. */
	forget(slug: string, text: string): string[] {
		const needle = text.trim().toLowerCase();
		if (!needle) throw new Error("Say which note to forget.");
		const removed: string[] = [];
		const kept = readText(this.memoryFile(slug))
			.split("\n")
			.filter(line => {
				if (!line.toLowerCase().includes(needle)) return true;
				removed.push(line);
				return false;
			});
		if (removed.length > 0) writeAtomic(this.memoryFile(slug), kept.join("\n"));
		return removed;
	}

	/** The coordinator's decision on a thread; replaces the one before. */
	decide(slug: string, id: string, decision: Pick<Thread, "waitingOn" | "needsUser"> = {}): void {
		const thread = this.thread(slug, id);
		if (!thread) throw new Error(`No thread "${id}".`);
		this.saveThread(slug, {
			...thread,
			// A failure that was dealt with is history.
			state: thread.state === "failed" ? "idle" : thread.state,
			waitingOn: decision.waitingOn,
			needsUser: decision.needsUser,
			decidedAt: Date.now(),
			undecided: undefined,
		});
	}

	waiters(slug: string, ids: string[]): Thread[] {
		return this.threads(slug).filter(
			item => item.state !== "resolved" && !ids.includes(item.id) && item.waitingOn?.some(id => ids.includes(id)),
		);
	}

	/** These stopped and cannot go on until the coordinator decides. */
	oweDecision(slug: string, threads: Thread[]): void {
		for (const { id, state } of threads) {
			if (state !== "working") this.patchThread(slug, id, { undecided: { at: Date.now() } });
		}
	}

	/**
	 * Threads the coordinator still owes a decision after its turn ended at `turnEnd`,
	 * and those that have waited for long. Each is returned once, then left to the user.
	 */
	takeUndecided(slug: string, turnEnd: number, now = Date.now()): Thread[] {
		const found: Thread[] = [];
		for (const item of this.threads(slug)) {
			if (item.state === "working" || item.state === "resolved") continue;
			const { undecided } = item;
			const stale = !undecided && item.waitingOn && now - (item.decidedAt ?? item.updatedAt) > STALE_MS;
			if (undecided ? undecided.at > turnEnd : !stale) continue;
			if (undecided?.asked) {
				const needsUser = item.needsUser ?? "The coordinator has not decided how it goes on";
				this.patchThread(slug, item.id, { undecided: undefined, waitingOn: undefined, needsUser });
				continue;
			}
			this.patchThread(slug, item.id, { undecided: { at: now, asked: true } });
			found.push(item);
		}
		return found;
	}

	/**
	 * For a project from before threads had a purpose, once. Returns the notes it kept
	 * on waiting threads, or undefined when there is nothing to go through.
	 */
	takeUntracked(slug: string): string | undefined {
		if (this.get(slug)?.tracked) return undefined;
		this.update(slug, { tracked: true });
		const file = path.join(this.dir(slug), "waits.json");
		const notes = readJson<Array<{ thread: string; on: string[]; note: string }>>(file) ?? [];
		for (const { thread, on } of notes) this.patchThread(slug, thread, { waitingOn: on });
		if (fs.existsSync(file)) fs.renameSync(file, `${file}.old`);
		if (!this.threads(slug).some(item => item.state !== "resolved")) return undefined;
		return notes.map(({ thread, note }) => `${thread}: ${note}`).join("\n\n");
	}

	/** Threads whose tab has served its purpose; messaging one opens a new tab. */
	finished(slug: string): Thread[] {
		const delivered = this.get(slug)?.delivered ?? {};
		return this.threads(slug).filter(
			item =>
				item.terminal &&
				!item.kept &&
				!item.undecided &&
				item.state !== "working" &&
				(item.run ?? 0) <= (delivered[item.id] ?? 0) &&
				groupOf(item) !== "Needs you",
		);
	}

	#threadFile(slug: string, id: string): string {
		return path.join(this.dir(slug), "threads", `${encodeURIComponent(id)}.json`);
	}

	/** A thread still marked working whose process is gone was cut off mid-run. */
	thread(slug: string, id: string): Thread | undefined {
		const thread = readJson<Thread>(this.#threadFile(slug, id));
		if (thread?.state !== "working" || pidAlive(thread.pid)) return thread;
		return { ...thread, state: "failed", summary: "Its session ended mid-run; message it to continue." };
	}

	saveThread(slug: string, thread: Thread): void {
		writeAtomic(
			this.#threadFile(slug, thread.id),
			`${JSON.stringify({ ...thread, updatedAt: Date.now() }, null, "\t")}\n`,
		);
	}

	patchThread(slug: string, id: string, patch: Partial<Thread>): Thread | undefined {
		const thread = this.thread(slug, id);
		if (!thread) return undefined;
		const next = { ...thread, ...patch };
		this.saveThread(slug, next);
		return next;
	}

	threads(slug: string): Thread[] {
		const dir = path.join(this.dir(slug), "threads");
		if (!fs.existsSync(dir)) return [];
		return fs
			.readdirSync(dir)
			.filter(file => file.endsWith(".json"))
			.map(file => this.thread(slug, decodeURIComponent(file.slice(0, -5))))
			.filter((thread): thread is Thread => thread !== undefined)
			.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	grouped(slug: string): Map<Group, Thread[]> {
		const groups = new Map<Group, Thread[]>(GROUPS.map(group => [group, []]));
		for (const thread of this.threads(slug)) groups.get(groupOf(thread))?.push(thread);
		return groups;
	}
}
