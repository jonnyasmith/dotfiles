import * as fs from "node:fs";
import * as path from "node:path";

// Project state on disk, shared by the coordinator and its threads, which are
// separate omp processes. Nothing is cached, each thread has its own file, and
// every write is an atomic rename. Threads never write project.json.
//
//   <root>/<slug>/project.json
//   <root>/<slug>/INSTRUCTIONS.md     standing brief, sent to every new thread
//   <root>/<slug>/memory/MEMORY.md    index every thread starts with
//   <root>/<slug>/files/              deliverables that belong to no repository
//   <root>/<slug>/worktrees/<id>/     one checkout per thread and repository
//   <root>/<slug>/threads/<id>.json

export const INSTRUCTIONS_MAX = 16_000;
const MEMORY_INJECT_MAX = 12_000;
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

export type Reported = "review" | "blocked" | "done";
export type ThreadState = "working" | "idle" | "failed" | "resolved" | Reported;

export interface Thread {
	id: string;
	title: string;
	state: ThreadState;
	/** What the thread last said about itself; outlives the run that said it. */
	reported?: Reported;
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

export const GROUPS = ["Waiting on you", "Ready for review", "Working", "Idle", "Resolved"] as const;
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

export function groupOf(thread: Thread, now = Date.now()): Group {
	switch (thread.state) {
		case "blocked":
		case "failed":
			return "Waiting on you";
		case "review":
			return "Ready for review";
		case "working":
			return "Working";
		case "resolved":
			return "Resolved";
		default:
			return now - thread.updatedAt > AUTO_RESOLVE_MS ? "Resolved" : "Idle";
	}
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
