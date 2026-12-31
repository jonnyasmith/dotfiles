import * as fs from "node:fs";
import * as path from "node:path";

// Project state on disk, shared by separate omp processes. Nothing is cached and
// every write is an atomic rename. Threads never write project.json.
//   <root>/<slug>/project.json
//   <root>/<slug>/INSTRUCTIONS.md     standing brief, sent to every new thread
//   <root>/<slug>/memory/MEMORY.md    index every thread starts with
//   <root>/<slug>/files/              deliverables that belong to no repository
//   <root>/<slug>/worktrees/<id>/     one checkout per thread and repository
//   <root>/<slug>/threads/<id>.json

export const INSTRUCTIONS_MAX = 16_000;
const MEMORY_INJECT_MAX = 12_000;
const STALE_MS = 12 * 60 * 60 * 1000;
/** Longest `purpose` or `next`: a thread's record says where it stands, it is not a brief. */
const LINE_MAX = 200;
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
	/** Its threads have a purpose and a next step; projects from before that are checked once. */
	tracked?: boolean;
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
	/** What it is for, in a line. */
	purpose?: string;
	/** What happens next, in a line; what the user has to do when `needsUser`. */
	next?: string;
	/** Threads that have to deliver before it goes on. */
	waitingOn?: string[];
	needsUser?: boolean;
	/** When the coordinator last decided what happens next. */
	decidedAt?: number;
	/** The coordinator owes it a next step since `at`; it is asked once more, then the user is shown. */
	undecided?: { at: number; asked?: boolean; gaveUp?: boolean };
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
 * decides what happens next. herdr's sidebar follows the same rules: THREAD_STATES
 * in the over9k mod.
 */
export function groupOf(thread: Thread, now = Date.now()): Group {
	const age = now - thread.updatedAt;
	if (thread.state === "working") return "Working";
	if (thread.state === "resolved") return "Resolved";
	if (thread.needsUser || thread.state === "failed" || thread.undecided?.gaveUp) return "Needs you";
	if (thread.waitingOn?.length || thread.state === "waiting") return "Waiting on a thread";
	if (thread.state === "blocked") return age > UNHANDLED_MS ? "Needs you" : "Idle";
	if (age > AUTO_RESOLVE_MS) return "Resolved";
	return thread.state === "idle" ? "Idle" : "Done";
}

export function line(text: string, what: string): string {
	const short = text.replace(/\s+/g, " ").trim();
	if (!short) throw new Error(`${what} is empty.`);
	if (short.length <= LINE_MAX) return short;
	throw new Error(`${what} is ${short.length} characters; keep it under ${LINE_MAX}. Say where the thread stands, not what you will tell it.`);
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
		const project: Project = { slug, name: name.trim(), goal, cwd, folders: [], tracked: true, createdAt: Date.now() };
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

	/** The coordinator's decision on a thread; replaces the one before. */
	decide(slug: string, id: string, next: Pick<Thread, "next" | "waitingOn" | "needsUser">): Thread {
		const thread = this.thread(slug, id);
		if (!thread) throw new Error(`No thread "${id}".`);
		const decided: Thread = {
			...thread,
			// A failure that was dealt with is history.
			state: thread.state === "failed" ? "idle" : thread.state,
			waitingOn: undefined,
			needsUser: undefined,
			...next,
			decidedAt: Date.now(),
			undecided: undefined,
		};
		this.saveThread(slug, decided);
		return decided;
	}

	/** Threads that stopped to wait for any of `ids`. */
	waiters(slug: string, ids: string[]): Thread[] {
		return this.threads(slug).filter(
			item => item.state !== "working" && item.state !== "resolved" && item.waitingOn?.some(id => ids.includes(id)),
		);
	}

	/** What was decided for these is out of date. */
	oweNext(slug: string, ids: string[], patch: Partial<Thread> = {}): void {
		for (const id of ids) this.patchThread(slug, id, { ...patch, undecided: { at: Date.now() } });
	}

	/**
	 * Threads still without a next step when the coordinator's turn ended at `turnEnd`,
	 * and those that have waited for long. Each is returned once per occasion.
	 */
	takeUndecided(slug: string, turnEnd: number, now = Date.now()): Thread[] {
		const found: Thread[] = [];
		for (const item of this.threads(slug)) {
			if (item.state === "working" || item.state === "resolved") continue;
			const { undecided } = item;
			const stale = !undecided && item.waitingOn && now - (item.decidedAt ?? item.updatedAt) > STALE_MS;
			if (undecided ? undecided.gaveUp || undecided.at > turnEnd : !stale) continue;
			if (undecided?.asked) {
				this.patchThread(slug, item.id, { undecided: { ...undecided, gaveUp: true } });
				continue;
			}
			this.patchThread(slug, item.id, { undecided: { at: now, asked: true } });
			found.push(item);
		}
		return found;
	}

	/**
	 * For a project from before threads had a next step, once: every open thread owes
	 * one. Returns the wait notes it kept instead, or undefined when there is nothing to do.
	 */
	takeUntracked(slug: string): string | undefined {
		if (this.get(slug)?.tracked) return undefined;
		this.update(slug, { tracked: true });
		const file = path.join(this.dir(slug), "waits.json");
		const notes = readJson<Array<{ thread: string; on: string[]; note: string }>>(file) ?? [];
		for (const { thread, on } of notes) this.patchThread(slug, thread, { waitingOn: on });
		if (fs.existsSync(file)) fs.renameSync(file, `${file}.old`);
		const open = this.threads(slug).filter(item => groupOf(item) !== "Resolved");
		this.oweNext(slug, open.filter(item => item.state !== "working").map(item => item.id));
		return open.length > 0 ? notes.map(({ thread, note }) => `${thread}: ${note}`).join("\n\n") : undefined;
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
