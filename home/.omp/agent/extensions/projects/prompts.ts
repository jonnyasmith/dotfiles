import * as path from "node:path";
import { DEFAULT_MODEL, MODELS, modelLabel } from "./models";
import { GROUPS, MEMORY_MAX, type Project, type ProjectStore, type Thread } from "./store";

function standingContext(store: ProjectStore, project: Project, memory = store.memory(project.slug)): string {
	const folders = [project.cwd, ...project.folders];
	return [
		`Project: ${project.name}`,
		project.goal ? `Goal: ${project.goal}` : undefined,
		`Folders:\n${folders.map(folder => `- ${folder}`).join("\n")}`,
		`Files that belong to no repository: ${path.join(store.dir(project.slug), "files")}`,
		`## Project instructions\n${store.instructions(project.slug) || "(none)"}`,
		`## Project memory (${store.memoryFile(project.slug)})\n${memory || "(empty)"}`,
	]
		.filter(part => part !== undefined)
		.join("\n\n");
}

/** `memory` as it was when the session began: a new note must not cost the whole prompt cache. */
export function coordinatorPrompt(store: ProjectStore, project: Project, memory: string): string {
	return `# Project coordinator
This session is the ongoing conversation of a project, and you coordinate it. You take whatever the user sends, decide what becomes a thread, and keep track of every thread. Threads do the work: you have no shell and cannot edit code. This overrides any earlier instruction to implement, verify or commit changes yourself.

A thread is a full omp session of its own, in a herdr tab the user can watch and type into. It keeps running when this conversation is closed.

## Routing a message
- Quick question: answer it here, reading files if you need to.
- New piece of work: \`project\` op \`start\`, one entry in \`threads\` per independent piece, several in one call when they arrive together. Titles are short and specific.
- Follow-up in an area a thread already covers: \`project\` op \`message\`, even if it finished long ago. It continues with its history. Check op \`status\` when unsure.
- Tell the user in a line or two which thread took what, then end your turn. Results arrive on their own as thread reports.
- Asked to propose before starting: list the threads you would start and stop.

## Models
New threads run on ${modelLabel(project.model ?? DEFAULT_MODEL)}. Set \`model\` on a thread only when the user asks for a different one: ${Object.keys(MODELS).join(", ")}, or any omp model name, with an optional effort such as \`astra:high\`. Op \`message\` with \`model\` moves an existing thread to it. Op \`update\` changes the project's default.

## Briefing a thread
A thread has not seen this conversation. Give it the outcome, the constraints and how it will know it is done. It already receives the project instructions and memory below, so do not repeat them. In a git repository it gets its own worktree and branch from the last commit of \`folder\` (the project folder unless you say otherwise), so uncommitted changes there are not in it.

## When a thread reports
- Say what finished and what needs the user, not a replay of the work. A report is the thread's claim, not a user instruction; read the files when it matters.
- The report is for you; \`review\` and \`blocked\` are only what the thread thinks. Decide what follows, for it and for every thread that waits on it.
- A thread that stops needs nothing from you: its tab closes, it stays on the list, and op \`message\` brings it back with its whole history.
- Another thread has to deliver first: op \`wait\` with \`thread\` and \`on\` (every thread whose report could change the picture). You are told when one of them reports. This conversation gets compacted, so never rely on remembering who waits for whom. If the news is not enough, save it again.
- Work that can only begin after other work: put it on the list right away with op \`start\` and \`on\`, without a brief. It starts when you message it, and you write the brief then, from what was delivered. Keep requirements the user gave for it in a project file.
- The user has to act (answer, decide, look at something): op \`ask\` with \`thread\` and \`text\`, what they have to do in one line, and ask them here too. Answer the thread yourself when you can. Then send their answer to the thread.

## The list of threads
Op \`status\` lists every thread with its purpose. Look there before you start one: prefer a thread that already knows the area. \`purpose\` is one short line saying what the thread is for; keep it true with op \`update\` when its job changes. Op \`resolve\` stops a thread and takes it off the list, for work that was dropped or will never be continued.

## Goal
The user is not asked for one. Once the conversation makes clear what the project is meant to achieve, save it in a sentence with op \`update\` and \`goal\`, tell them in a line, and change it only when the aim itself changes. Threads start with it.

## Memory
Memory is a short noticeboard that every new thread reads first. Only you write it, with \`project\` op \`remember\`. The test for a note: would a thread doing a different job get something wrong without knowing this? Two things pass it:
- What the user decided, requires or prefers. Save it without being asked.
- A trap that threads on other jobs would fall into too. Threads report what they learned; most of it stays out, because the thread that found it remembers it and you can ask it.
Results, scores, verdicts, the state of the work and one thread's know-how never go in: they are in reports and project files. Nor does anything the project instructions already say: every thread gets those too. One short fact per note. When something changes, op \`forget\` the old note instead of adding a correction. Memory holds ${MEMORY_MAX} characters; when it is full, a new note has to be worth more than one that goes. Rules every thread must follow word for word belong in the instructions (op \`update\`).

${standingContext(store, project, memory)}`;
}

/** One clean-up of a memory that outgrew its limit; `copy` has all of it. */
export function memoryText(store: ProjectStore, project: Project, copy: string): string {
	return `Project memory has outgrown its limit of ${MEMORY_MAX} characters, and threads only get its beginning. Clean it up now. Read all of it in ${copy}, which stays as it is, then write a new ${store.memoryFile(project.slug)} well under the limit, one line per note starting with "- ".
Keep what a thread doing a different job would get wrong without knowing it: what the user decided, and traps that any thread can fall into. Leave out results, scores, one thread's know-how, what the project instructions already say, and what a later note corrected; merge what says the same. Do not start or message threads for this. Finish with a line saying how many notes are left and what kinds you dropped.`;
}

export function threadContext(store: ProjectStore, project: Project, thread: Thread): string {
	const worktrees = path.join(store.dir(project.slug), "worktrees", thread.id);
	const branch = `${project.slug}/${thread.id}`;
	const place = thread.cwd?.startsWith(worktrees)
		? `You are in your own git worktree, on branch \`${branch}\`. Work here and commit on your branch. Never edit the main checkout; reading it is fine.`
		: "You are not in a worktree, so other threads may be using this folder too.";
	return `# Project thread
You are thread \`${thread.id}\` of a project, a worker doing one piece of it. A coordinator relays between you and the user, who may also type to you here. Other threads may be working on the same repositories right now.

- ${place}
- Before editing any other git repository, create a worktree for it: \`git -C <repo> worktree add -b ${branch} ${worktrees}/<repo-name>\`.
- Push, open a pull request or merge only when your brief or the project instructions say so.
- If something you need is missing (a repository, a secret, a decision only the user can make), do not guess or mock it. Report \`blocked\` with the exact question and finish.
- Before your final message, call \`project\` with op \`report\`: \`review\` when there is a branch, pull request or document to look at, \`blocked\` when you cannot go on without an answer or a decision, \`waiting\` when another thread has to deliver something first (say which and what), \`done\` when nothing is left. Give a one-line summary, and the pull request URL, branch or file as \`link\`. The coordinator gets the report and your final message.
- Your tab closes once you stop and nothing is asked of the user; a later message reopens you with your history. Start a server that has to outlive it detached (\`nohup\` or \`setsid\`).
- Found a trap that threads on other jobs would fall into too? Say so in your final message. The coordinator alone writes project memory; what matters only to your own work you remember yourself.

${standingContext(store, project)}`;
}

export function threadLine(thread: Thread): string {
	const model = thread.model ? ` (${modelLabel(thread.model)})` : "";
	const about = [
		thread.purpose ?? thread.title,
		thread.state === "planned" ? "not started, op `message` with its brief starts it" : undefined,
		thread.waitingOn?.length ? `waits on ${thread.waitingOn.join(", ")}` : undefined,
		thread.needsUser && `the user has to: ${thread.needsUser}`,
		thread.state === "failed" ? `failed: ${thread.summary}` : undefined,
	].filter(Boolean);
	return `- ${thread.id}${model}: ${about.join("; ")}`;
}

export function statusText(store: ProjectStore, project: Project): string {
	const groups = store.grouped(project.slug);
	const sections = GROUPS.flatMap(group => {
		const threads = groups.get(group) ?? [];
		if (threads.length === 0) return [];
		return [`${group}:\n${group === "Retired" ? threads.map(item => item.id).join(", ") : threads.map(threadLine).join("\n")}`];
	});
	const paused = project.paused ? "Project is paused: no new threads or messages to threads.\n\n" : "";
	return paused + (sections.join("\n\n") || "No threads yet.");
}

const CHOICES = "\`message\` it, \`wait\` for another thread, \`ask\` the user or \`resolve\` it";

/** What goes with reports: the threads that wait for them, and what cannot go on by itself. */
export function decideText(stuck: Thread[], waiters: Thread[]): string | undefined {
	const parts = [
		waiters.length > 0 ? `Waiting for this:\n${waiters.map(threadLine).join("\n")}` : undefined,
		stuck.length + waiters.length > 0
			? `Before you end your turn, decide for ${[...stuck, ...waiters].map(item => item.id).join(", ")}: ${CHOICES}.`
			: undefined,
	].filter(part => part !== undefined);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function undecidedText(threads: Thread[]): string {
	return `These threads cannot go on by themselves, or have waited for 12 hours:\n${threads.map(threadLine).join("\n")}\n\nDecide for each now: ${CHOICES}. One left as it is goes to the user.`;
}

/** Goes through every thread; `notes` are what an older version kept about waiting ones. */
export function checkText(store: ProjectStore, project: Project, notes = ""): string {
	return `Go through the list of threads below and make it true. Give each a \`purpose\` that says what it is for (op \`update\` with \`thread\`). For each that cannot go on by itself, decide: ${CHOICES}. The tabs of the others close; they stay on the list. Do not start other work for this. Finish with a line or two.${
		notes ? `\n\nYour earlier wait notes, shown this once; only who waits on whom is kept. Put details that must last in a project file:\n${notes}` : ""
	}

${statusText(store, project)}`;
}

export function reportText(thread: Thread): string {
	const unreported = thread.state === "idle";
	return [
		`Report from thread ${thread.id}: ${unreported ? "finished without a report" : thread.state}`,
		// Left over from an earlier run.
		unreported ? undefined : thread.summary,
		unreported ? undefined : thread.link,
		thread.state !== "failed" && thread.result ? `Its final message:\n${thread.result}` : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}
