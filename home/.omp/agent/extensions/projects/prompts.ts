import * as path from "node:path";
import { DEFAULT_MODEL, MODELS, modelLabel } from "./models";
import { GROUPS, type Project, type ProjectStore, type Thread } from "./store";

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
- The report is for you; \`review\` and \`blocked\` are only what the thread thinks. Decide what happens next, for it and for every thread that waits on it.

## Every thread has a next step
A thread's record says where it stands: its purpose, its state, the threads it waits on and what happens next, in one line. Records outlive this conversation, which gets compacted, and come back to you with each report. Before you end a turn, every thread that reported or whose wait has news is in one of these:
- Working: op \`message\` with its next piece of work.
- Waiting on other threads: op \`wait\` with \`on\` (every thread whose report could change the picture) and \`next\`. If the news changes nothing, save it again.
- Needs the user: op \`ask\` with \`next\`, what they have to do, and ask them here too. Only if they have to act; answer the thread yourself when you can. Then send their answer to the thread.
- Closed: op \`resolve\`, once its result is used and nothing planned needs it. The history stays, and op \`message\` reopens it.
\`purpose\` and \`next\` are short status lines ("fit the kit to the new arms"), not briefs: you write what to tell a thread when the time comes, from its record and the reports. Details that must last belong in a file or in memory. When other work should start after a thread, say so in that thread's \`next\`.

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

export function threadLine(thread: Thread): string {
	const model = thread.model ? `, ${modelLabel(thread.model)}` : "";
	const about = [
		thread.purpose && `purpose: ${thread.purpose}`,
		thread.waitingOn?.length ? `waits on ${thread.waitingOn.join(", ")}` : undefined,
		thread.needsUser ? "needs the user" : undefined,
		thread.next && `next: ${thread.next}`,
	].filter(Boolean);
	const summary = thread.summary ? `\n  Last report: ${thread.summary}` : "";
	const link = thread.link ? ` (${thread.link})` : "";
	return `- ${thread.id} [${thread.state}${model}] ${about.join("; ")}${summary}${link}`;
}

export function statusText(store: ProjectStore, project: Project): string {
	const groups = store.grouped(project.slug);
	const sections = GROUPS.flatMap(group => {
		const threads = groups.get(group) ?? [];
		return threads.length > 0 ? [`${group}:\n${threads.map(threadLine).join("\n")}`] : [];
	});
	const paused = project.paused ? "Project is paused: no new threads or messages to threads.\n\n" : "";
	return paused + (sections.join("\n\n") || "No threads yet.");
}

const CHOICES = "\`message\` it, \`wait\`, \`ask\` the user or \`resolve\` it";

/** What goes with reports: the records of the threads they bear on. */
export function decideText(reported: Thread[], waiters: Thread[]): string {
	return [
		`Records of the threads that reported:\n${reported.map(threadLine).join("\n")}`,
		waiters.length > 0 ? `Waiting on them:\n${waiters.map(threadLine).join("\n")}` : undefined,
		`Give each of these a next step before you end your turn: ${CHOICES}.`,
	]
		.filter(part => part !== undefined)
		.join("\n\n");
}

export function undecidedText(threads: Thread[]): string {
	return `These threads have no next step, or have waited for 12 hours:\n${threads.map(threadLine).join("\n")}\n\nDecide for each now: ${CHOICES}. A thread left without one is shown to the user.`;
}

/** Goes through every thread; `notes` are what an older version kept about them. */
export function checkText(store: ProjectStore, project: Project, notes = ""): string {
	return `Go through every open thread below and make its record true: one next step for each that is not working (${CHOICES}), and a \`purpose\` for each without one (op \`update\` with \`thread\`; it also takes \`next\` for a working thread). Close what is finished and no longer needed. Do not start other work for this. Finish with one line per thread.${
		notes ? `\n\nYour earlier wait notes, shown this once. Keep the gist in one line; put what must last in a project file:\n${notes}` : ""
	}

${statusText(store, project)}`;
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
