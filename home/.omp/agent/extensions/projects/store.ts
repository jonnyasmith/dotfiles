import * as fs from "node:fs";
import * as path from "node:path";

// Project state on disk, shared by separate omp processes. Nothing is cached and
// every write is an atomic rename. Threads never write project.json or waits.json.
//   <root>/<slug>/project.json
//   <root>/<slug>/INSTRUCTIONS.md     standing brief, sent to every new thread
//   <root>/<slug>/memory/MEMORY.md    index every thread starts with
//   <root>/<slug>/files/              deliverables that belong to no repository
//   <root>/<slug>/worktrees/<id>/     one checkout per thread and repository
//   <root>/<slug>/threads/<id>.json
//   <root>/<slug>/waits.json          the coordinator's notes on who waits for what

export const INSTRUCTIONS_MAX = 16_000;
const MEMORY_INJECT_MAX = 12_000;
/** How long the coordinator has to deal with a note before it is asked about it. */
const CHASE_MS = 60_000;
const STALE_MS = 12 * 60 * 60 * 1000;
/** How long a blocked thread is the coordinator's to deal with before the user is shown it. */
const UNHANDLED_MS = 2 * 60_000;
const AUTO_RESOLVE_MS = 7 * 24 * 60 * 60 * 1000;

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
	archived?: boolean;
	createdAt: number;
}

export type Reported = "review" | "blocked" | "waiting" | "done";
export type ThreadState = "working" | "idle" | "failed" | "resolved" | Reported;

export interface Thread {
	id: string;
	title: string;
	state: ThreadState;
	/** What the thread last said about itself; outlives the run that said it. */
	reported?: Reported;
	/** What the coordinator says the user has to do for it. */
	ask?: string;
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
	cwd?: string;
	/** herdr-core terminal; it may have ended since. */
	terminal?: string;
	/** Process running the thread, to tell "working" from "died mid-run". */
	pid?: number;
	createdAt: number;
	updatedAt: number;
}

/** The coordinator's note on work that cannot go on until other threads deliver. */
export interface Wait {
	/** Thread that waits, or the title of work not started yet. */
	thread: string;
	/** Threads whose reports could change the picture. */
	on: string[];
	note: string;
	since: number;
	updatedAt: number;
	/** Last news from a thread in `on` that the note does not take into account yet. */
	dueAt?: number;
	/** Threads that news came from. */
	news?: string[];
	chasedAt?: number;
}

export const GROUPS = [
	"Needs you",
	"Working",
	"Waiting on a thread",
	"Done",
	"Idle",
	"Resolved",
] as const;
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

/**
 * Where a thread stands for the user. What it reports is for the coordinator, who
 * decides whether the user is needed (`ask`) or another thread (`noted`: it has a wait note).
 * herdr's sidebar follows the same rules: THREAD_STATES in the over9k mod.
 */
export function groupOf(thread: Thread, noted = false, now = Date.now()): Group {
	const age = now - thread.updatedAt;
	if (thread.state === "working") return "Working";
	if (thread.state === "resolved") return "Resolved";
	if (thread.state === "failed" || thread.ask) return "Needs you";
	if (noted || thread.state === "waiting") return "Waiting on a thread";
	if (thread.state === "blocked") return age > UNHANDLED_MS ? "Needs you" : "Idle";
	if (age > AUTO_RESOLVE_MS) return "Resolved";
	return thread.state === "idle" ? "Idle" : "Done";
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

	create(name: string, cwd: string, goal?: string): Project {
		const slug = slugify(name);
		if (!slug) throw new Error("A project name needs at least one letter or digit.");
		if (fs.existsSync(this.dir(slug))) throw new Error(`Project "${slug}" already exists.`);
		const project: Project = { slug, name: name.trim(), goal, cwd, folders: [], createdAt: Date.now() };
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
		if (text.length <= MEMORY_INJECT_MAX) return text;
		return `${text.slice(0, MEMORY_INJECT_MAX)}\n[cut: read ${this.memoryFile(slug)} for the rest]`;
	}

	/** One line per note. O_APPEND keeps notes from concurrent threads whole. */
	remember(slug: string, note: string): void {
		const line = note.replace(/\s+/g, " ").trim();
		if (!line) throw new Error("Nothing to remember.");
		fs.mkdirSync(this.memoryDir(slug), { recursive: true });
		fs.appendFileSync(this.memoryFile(slug), `- ${line}\n`);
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

	waitsFile(slug: string): string {
		return path.join(this.dir(slug), "waits.json");
	}

	waits(slug: string): Wait[] {
		return readJson<Wait[]>(this.waitsFile(slug)) ?? [];
	}

	/** True once for a project from before wait notes; its coordinator still has them in its head. */
	takeUnseeded(slug: string): boolean {
		if (fs.existsSync(this.waitsFile(slug))) return false;
		this.#saveWaits(slug, []);
		return this.threads(slug).some(item => groupOf(item) !== "Resolved");
	}

	#saveWaits(slug: string, waits: Wait[]): void {
		writeAtomic(this.waitsFile(slug), `${JSON.stringify(waits, null, "\t")}\n`);
	}

	/** Replaces the thread's note, which also settles any news it was due for. */
	setWait(slug: string, thread: string, on: string[], note: string, now = Date.now()): void {
		const waits = this.waits(slug);
		const since = waits.find(item => item.thread === thread)?.since ?? now;
		const next = { thread, on: [...new Set(on)], note: note.trim(), since, updatedAt: now };
		this.#saveWaits(slug, [...waits.filter(item => item.thread !== thread), next]);
	}

	clearWait(slug: string, thread: string): boolean {
		const waits = this.waits(slug);
		const kept = waits.filter(item => item.thread !== thread);
		if (kept.length < waits.length) this.#saveWaits(slug, kept);
		return kept.length < waits.length;
	}

	/** The user is no longer needed; false when they were not. */
	settleAsk(slug: string, id: string): boolean {
		if (!this.thread(slug, id)?.ask) return false;
		this.patchThread(slug, id, { ask: undefined });
		return true;
	}

	/** Marks the notes that wait on any of `ids`; returns them. */
	markNews(slug: string, ids: string[], now = Date.now()): Wait[] {
		const touched: Wait[] = [];
		const waits = this.waits(slug).map(item => {
			const from = item.on.filter(id => ids.includes(id));
			if (from.length === 0) return item;
			const next = { ...item, dueAt: now, news: [...new Set([...(item.news ?? []), ...from])] };
			touched.push(next);
			return next;
		});
		if (touched.length > 0) this.#saveWaits(slug, waits);
		return touched;
	}

	/** Notes left as they were after news, or untouched for long. Each is returned once per occasion. */
	takeNeglected(slug: string, now = Date.now()): Wait[] {
		const neglected = (item: Wait): boolean => {
			const chased = item.chasedAt ?? 0;
			if (item.dueAt !== undefined && item.dueAt > chased) return now - item.dueAt > CHASE_MS;
			return now - Math.max(item.updatedAt, chased) > STALE_MS;
		};
		const waits = this.waits(slug);
		const found = waits.filter(neglected);
		if (found.length > 0) {
			this.#saveWaits(slug, waits.map(item => (found.includes(item) ? { ...item, chasedAt: now } : item)));
		}
		return found;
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
		const noted = new Set(this.waits(slug).map(item => item.thread));
		for (const thread of this.threads(slug)) groups.get(groupOf(thread, noted.has(thread.id)))?.push(thread);
		return groups;
	}
}
