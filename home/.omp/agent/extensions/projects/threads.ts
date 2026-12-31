import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Hc } from "./hc";
import { DEFAULT_MODEL } from "./models";
import { type Project, type ProjectStore, pidAlive, type Thread } from "./store";
import { Worktrees } from "./worktrees";

export interface NewThread {
	title: string;
	purpose: string;
	brief: string;
	folder?: string;
	model?: string;
}

/** "Fix login bug" → "FixLoginBug": thread id, folder and branch name. */
function threadId(title: string): string {
	const words = title.normalize("NFKD").match(/[A-Za-z0-9]+/g) ?? [];
	const id = words.map(word => word[0]?.toUpperCase() + word.slice(1)).join("").slice(0, 40);
	if (!id) throw new Error("A thread title needs at least one letter or digit.");
	return id;
}

/** Starts, continues and stops the omp sessions behind a project's threads. */
export class ThreadRunner {
	readonly #hc: Hc;
	readonly worktrees: Worktrees;

	constructor(
		readonly pi: ExtensionAPI,
		readonly store: ProjectStore,
	) {
		this.#hc = new Hc(pi);
		this.worktrees = new Worktrees(pi, store, terminal => this.#hc.isLive(terminal));
	}

	markCoordinator(slug: string | undefined): Promise<void> {
		return this.#hc.markCoordinator(slug);
	}

	/** One outcome line per requested thread; one failing does not stop the others. */
	async start(project: Project, requests: NewThread[]): Promise<string[]> {
		const prepared: Array<{ request: NewThread; thread?: Thread; problem?: string }> = [];
		// One at a time: git locks the repository while it adds a worktree.
		for (const request of requests) {
			try {
				prepared.push({ request, thread: await this.#prepare(project, request) });
			} catch (error) {
				prepared.push({ request, problem: error instanceof Error ? error.message : String(error) });
			}
		}
		return Promise.all(
			prepared.map(async ({ request, thread, problem }) => {
				if (!thread) return `Not started: ${request.title}: ${problem}`;
				try {
					await this.#launch(project, thread, request.brief);
					return `Started ${thread.id} in ${thread.cwd}`;
				} catch (error) {
					return `Not started: ${thread.id}: ${error instanceof Error ? error.message : String(error)}`;
				}
			}),
		);
	}

	/** Puts a thread on the list that starts with its first message. */
	plan(project: Project, request: Omit<NewThread, "brief">, on: string[]): Thread {
		const all = this.store.threads(project.slug);
		const waitingOn = on.map(name => {
			const found = all.find(item => item.id === name || item.title.toLowerCase() === name.trim().toLowerCase());
			if (!found) throw new Error(`No thread "${name}".`);
			return found.id;
		});
		const thread = this.#record(project, request, "planned");
		thread.waitingOn = [...new Set(waitingOn)];
		this.store.saveThread(project.slug, thread);
		return thread;
	}

	/** Continues a thread, reopening its session when it has ended; starts a planned one. */
	async message(project: Project, id: string, text: string, model?: string): Promise<void> {
		let thread = this.#get(project, id);
		if (model && model !== thread.model) thread = await this.setModel(project, id, model);
		if (thread.session && !thread.cwd) {
			try {
				thread = { ...thread, cwd: await this.#workplace(project, id, thread.folder) };
			} catch (error) {
				const summary = `It could not start: ${error instanceof Error ? error.message : String(error)}`;
				this.store.patchThread(project.slug, id, { state: "failed", summary });
				throw error;
			}
		}
		if (thread.purged) {
			await this.worktrees.restore(project.slug, thread);
			thread = this.#get(project, id);
		}
		if (await this.#hc.isLive(thread.terminal)) {
			await this.#hc.send(thread.terminal as string, `Message from the project coordinator:\n\n${text}`);
			// A finished thread that is messaged is no longer finished with.
			if (thread.state === "resolved") this.store.patchThread(project.slug, id, { state: "idle" });
			return;
		}
		await this.#launch(project, thread, text);
	}

	/** Takes effect when the thread is next messaged; its session is closed until then. */
	async setModel(project: Project, id: string, model: string): Promise<Thread> {
		const thread = this.#get(project, id);
		if (thread.state === "working") throw new Error(`${id} is working. Change its model when it is done.`);
		await this.close(thread);
		return this.store.patchThread(project.slug, id, { model }) as Thread;
	}

	async resolve(project: Project, id: string): Promise<void> {
		await this.close(this.#get(project, id));
		const thread = this.store.patchThread(project.slug, id, { state: "resolved", reported: undefined, needsUser: undefined, waitingOn: undefined, undecided: undefined });
		// Nobody needs to hear how a thread that is finished with ended.
		const { delivered } = this.store.get(project.slug) ?? project;
		this.store.update(project.slug, { delivered: { ...delivered, [id]: thread?.run ?? 0 } });
	}

	async close(thread: Thread): Promise<void> {
		if (thread.terminal) await this.#hc.close(thread.terminal);
	}

	/**
	 * Closed, not interrupted: omp puts an interrupted prompt back in its editor,
	 * where the next message would be added to it.
	 */
	async stopWorking(project: Project): Promise<void> {
		const working = this.store.threads(project.slug).filter(item => item.state === "working");
		await Promise.all(working.map(item => this.close(item)));
	}

	#get(project: Project, id: string): Thread {
		const thread = this.store.thread(project.slug, id);
		if (!thread) throw new Error(`No thread "${id}".`);
		return thread;
	}

	#record(project: Project, request: Omit<NewThread, "brief">, state: Thread["state"]): Thread {
		const base = threadId(request.title);
		let id = base;
		for (let n = 2; this.store.thread(project.slug, id); n++) id = `${base}${n}`;
		const now = Date.now();
		return {
			id,
			title: request.title.trim(),
			purpose: request.purpose,
			state,
			// Until the thread reports its own process, it lives or dies with this one.
			pid: process.pid,
			session: crypto.randomUUID(),
			model: request.model ?? project.model ?? DEFAULT_MODEL,
			folder: request.folder,
			createdAt: now,
			updatedAt: now,
		};
	}

	async #prepare(project: Project, request: NewThread): Promise<Thread> {
		const thread = this.#record(project, request, "working");
		thread.cwd = await this.#workplace(project, thread.id, request.folder);
		this.store.saveThread(project.slug, thread);
		return thread;
	}

	/** A worktree of its own in a git repository, the folder itself elsewhere. */
	async #workplace(project: Project, id: string, requested: string | undefined): Promise<string> {
		const folder = path.resolve(project.cwd, requested ?? ".");
		if (!fs.existsSync(folder)) throw new Error(`No such folder: ${folder}`);
		const inside = await this.pi.exec("git", ["-C", folder, "rev-parse", "--show-toplevel"]);
		if (inside.code !== 0) return folder;
		const repository = inside.stdout.trim();
		const worktree = path.join(this.store.dir(project.slug), "worktrees", id, path.basename(repository));
		const added = await this.pi.exec(
			"git",
			["-C", repository, "worktree", "add", "-b", `${project.slug}/${id}`, worktree],
			{ timeout: 300_000 },
		);
		if (added.code !== 0) throw new Error(added.stderr.trim());
		return path.join(worktree, path.relative(repository, fs.realpathSync(folder)));
	}

	/** Threads from before herdr were subagents: their transcript lies beside the coordinator's. */
	#adopt(project: Project, thread: Thread): Thread {
		if (thread.terminal === undefined && pidAlive(thread.pid)) {
			throw new Error(`${thread.id} still belongs to an omp started before the switch to herdr. Quit that omp first.`);
		}
		const fork = project.session && path.join(project.session.replace(/\.jsonl$/, ""), `${thread.id}.jsonl`);
		if (!fork || !fs.existsSync(fork)) throw new Error(`The conversation of ${thread.id} is gone. Start a new thread.`);
		const worktree = path.join(this.store.dir(project.slug), "worktrees", thread.id, path.basename(project.cwd));
		return { ...thread, session: crypto.randomUUID(), fork, cwd: fs.existsSync(worktree) ? worktree : project.cwd };
	}

	async #launch(project: Project, previous: Thread, text: string): Promise<void> {
		const thread = previous.session ? previous : this.#adopt(project, previous);
		await this.close(thread);
		const model = thread.model ?? project.model ?? DEFAULT_MODEL;
		this.store.saveThread(project.slug, {
			...thread,
			model,
			state: "working",
			pid: process.pid,
			terminal: undefined,
			reported: undefined,
			needsUser: undefined,
			waitingOn: undefined,
			undecided: undefined,
			// An old failure says nothing about the new attempt.
			summary: thread.state === "failed" ? undefined : thread.summary,
		});
		const space = await this.#hc.space();
		const labels: Record<string, string> = {
			project: project.slug,
			task: thread.title,
			"project.session": thread.session as string,
			"project.model": model,
		};
		if (thread.fork) labels["project.fork"] = thread.fork;
		if (space) labels["herdr.space"] = space;
		let failure: string;
		let terminal: string | undefined;
		try {
			const { address, problem } = await this.#hc.launch({ cwd: thread.cwd ?? project.cwd, labels, text });
			// From here on the thread keeps its own record.
			if (!problem) return;
			terminal = address;
			failure = problem;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		this.store.patchThread(project.slug, thread.id, {
			state: "failed",
			terminal,
			summary: "It did not start; message it to try again.",
		});
		throw new Error(failure);
	}
}
