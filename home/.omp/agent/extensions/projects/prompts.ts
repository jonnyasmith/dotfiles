import * as path from "node:path";
import { DEFAULT_MODEL, MODELS, modelLabel } from "./models";
import { GROUPS, type Project, type ProjectStore, type Thread, type Wait } from "./store";

function standingContext(store: ProjectStore, project: Project): string {
	const folders = [project.cwd, ...project.folders];
	return [
		`Project: ${project.name}`,
		project.goal ? `Goal: ${project.goal}` : undefined,
		`Folders:\n${folders.map(folder => `- ${folder}`).join("\n")}`,
		`Files that belong to no repository: ${path.join(store.dir(project.slug), "files")}`,
		`## Project instructions\n${store.instructions(project.slug) || "(none)"}`,
		`## Project memory (index: ${store.memoryFile(project.slug)})\n${store.memory(project.slug) || "(empty)"}`,
	]
		.filter(part => part !== undefined)
		.join("\n\n");
}

export function coordinatorPrompt(store: ProjectStore, project: Project): string {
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
- The report is for you. Decide who has to act on it: you, another thread, or the user. \`review\` and \`blocked\` are only what the thread thinks.
- Only if the user has to act (answer, decide, look at something): \`project\` op \`ask\` with \`thread\` and \`text\`, one line saying what they have to do, and ask them here too. The thread is then marked as needing them until it works again; if it needs no message after their answer, use op \`clear\`. Send their answer to the thread.
- Answer a \`blocked\` thread yourself when you can, or save a wait note if another thread has the answer. Left alone for two minutes, it is shown to the user as needing them.
- Close finished threads yourself: op \`resolve\` once a thread has nothing left to do, its result has been used, no wait note or planned work needs it, and the user has nothing left to look at. It closes the tab; the history stays, and op \`message\` reopens it.

## Work that waits on other work
This conversation gets compacted, so never rely on remembering who waits for what. Keep it in wait notes, which are saved outside it.
- As soon as a thread cannot go on, or work cannot start, until another thread delivers: \`project\` op \`wait\` with \`thread\` (who waits, or the title you will start it under), \`on\` (every thread whose report could change the picture) and \`text\`.
- Write \`text\` for a reader who has forgotten everything: what is awaited, what is ready, and what to do for each way it can arrive (one first, the other first, both together).
- There is one note per waiting thread; saving it again replaces it. When a thread in \`on\` reports, the note comes with the report.
- Then decide, act on it, and leave the note true: save it again as things now stand, with what you learned, or use op \`clear\` when nothing is left to wait for. If the report changes nothing, save it again saying so.
- You may give a waiting thread other work meanwhile.

## Memory
When the user states a decision, requirement, pitfall or a preference about how you run the project, save it with \`project\` op \`remember\` without being asked. One self-contained fact per note. Use op \`forget\` when it stops being true. Longer notes go in their own file beside the index, with a line in the index pointing at it. Rules every thread must follow word for word belong in the instructions (op \`update\`).

${standingContext(store, project)}`;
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
- Learned something later threads need (a pitfall, a decision)? Save it with \`project\` op \`remember\`.

${standingContext(store, project)}`;
}

function threadLine(thread: Thread): string {
	const model = thread.model ? `, ${modelLabel(thread.model)}` : "";
	const ask = thread.ask ? ` — the user has to: ${thread.ask}` : "";
	const summary = thread.summary ? ` — ${thread.summary}` : "";
	const link = thread.link ? ` (${thread.link})` : "";
	return `- ${thread.id} [${thread.state}${model}]${ask}${summary}${link}`;
}

export function statusText(store: ProjectStore, project: Project): string {
	const groups = store.grouped(project.slug);
	const sections = GROUPS.flatMap(group => {
		const threads = groups.get(group) ?? [];
		return threads.length > 0 ? [`${group}:\n${threads.map(threadLine).join("\n")}`] : [];
	});
	const paused = project.paused ? "Project is paused: no new threads or messages to threads.\n\n" : "";
	const waits = store.waits(project.slug);
	if (waits.length > 0) sections.push(`Wait notes:\n${waits.map(waitText).join("\n")}`);
	return paused + (sections.join("\n\n") || "No threads yet.");
}

export function waitText(wait: Wait): string {
	const news = wait.news?.length ? `; news since this was written from ${wait.news.join(", ")}` : "";
	return `- ${wait.thread} waits on ${wait.on.join(", ")} (written ${new Date(wait.updatedAt).toISOString().slice(0, 16)}Z${news}): ${wait.note}`;
}

const SETTLE_NOTES =
	"For each: decide what this means, act on it, then save the note again as things now stand (op `wait`) or drop it (op `clear`).";

/** What goes with reports: the notes they bear on, and threads that wait without one. */
export function reportNotes(waits: Wait[], unrecorded: Thread[]): string | undefined {
	const parts = [
		waits.length > 0 ? `Your wait notes on this:\n${waits.map(waitText).join("\n")}\n${SETTLE_NOTES}` : undefined,
		unrecorded.length > 0
			? `Waiting on another thread, with no wait note: ${unrecorded.map(item => item.id).join(", ")}. Write one now (op \`wait\`).`
			: undefined,
	].filter(part => part !== undefined);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** Has the coordinator write down what so far only its conversation holds. */
export function reviewText(store: ProjectStore, project: Project): string {
	return `Check your threads and wait notes. The notes are the lasting record of which work waits on which thread, and must hold everything about that which you now know only from this conversation.
Go through every thread below that is not resolved, and any work you mean to start later. For each that cannot go on until another thread delivers, save a note with \`project\` op \`wait\`; clear notes that no longer hold. A thread can wait whatever its state says: \`blocked\` was also used for this. Read a thread's files if you are unsure. 
Then make the rest true: op \`ask\` for each thread the user has to act on, op \`resolve\` for each that is finished and no longer needed. Do not message threads or start work for this. Finish with one line per thread.

${statusText(store, project)}`;
}

export function chaseText(waits: Wait[]): string {
	return `Wait notes that need another look: there was news they do not take into account, or they have not changed for 12 hours.\n${waits.map(waitText).join("\n")}\n${SETTLE_NOTES} Op \`status\` shows where the threads are.`;
}

export function reportText(thread: Thread): string {
	return [
		`Report from thread ${thread.id}: ${thread.state === "idle" ? "finished without a report" : thread.state}`,
		thread.summary,
		thread.link,
		thread.state !== "failed" && thread.result ? `Its final message:\n${thread.result}` : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}
