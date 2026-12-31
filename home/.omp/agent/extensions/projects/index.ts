import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_MODEL, MODELS, modelLabel, resolveModel, sameModel } from "./models";
import { checkText, coordinatorPrompt, decideText, memoryText, reportText, statusText, threadContext, threadLine, undecidedText } from "./prompts";
import { MEMORY_MAX, type Project, ProjectStore, purposeLine } from "./store";
import { ThreadRunner } from "./threads";
import { sizeText } from "./worktrees";

// Claude-style Projects: one long-lived coordinator conversation that starts
// and tracks threads. A thread is an omp session of its own in a herdr-core
// terminal, started from the `project-thread` template, so it outlives the
// coordinator. Coordinator and threads meet in the project files: a thread
// records its state there, and the coordinator watches them.
//
// The factory runs once per session, so the closure below is either a
// coordinator, a thread, or neither.

/** Session entry naming the project; travels with forks and moved sessions. */
const BINDING = "jonny.projects.binding";
const THREAD_CONTEXT = "jonny.projects.thread-context";
const REPORT = "jonny.projects.report";
const WIDGET = "projects";
const TICK_MS = 2_000;
const WIDGET_ROWS = 5;
/** A run this fresh may continue at once, e.g. when the user stops it to correct it. */
const SETTLE_MS = 3_000;
/** A report may start the coordinator's next turn right after one ends. */
const IDLE_MS = 5_000;
const RESULT_MAX = 6_000;
const STOPPED = "Stopped before it finished; message it to continue.";

/** The coordinator delegates; anything that could do the work itself is off. */
const COORDINATOR_TOOLS: Record<string, true> = {
	read: true,
	find: true,
	grep: true,
	glob: true,
	web_search: true,
	todo: true,
	ask: true,
	write: true,
	project: true,
};

const SUBCOMMANDS: Record<string, string> = {
	new: "Create a project here: /project new <name>",
	open: "Open a project: /project open [name]",
	threads: "Every thread, open or not: message one, change its model, take it off the list",
	check: "Have the coordinator go through the list of threads and make it true",
	instructions: "Edit the brief every new thread starts with",
	memory: "Edit the project memory",
	goal: "Set the one-line goal",
	folder: "Give threads another folder: /project folder <path>",
	model: "Model new threads run on: /project model <opus|astra|neon|any>[:effort]",
	purge: "Free disk space: remove working copies that hold nothing unsaved: /project purge [name]",
	limit: "Cap threads working at once: /project limit <n|off>",
	pause: "Stop running threads and block new ones",
	resume: "Lift a pause",
	archive: "Hide the project (open it by name to bring it back)",
};

export default function (pi: ExtensionAPI) {
	const type = pi.arktype;
	const store = new ProjectStore(path.join(getAgentDir(), "projects"));
	const runner = new ThreadRunner(pi, store);
	pi.setLabel("projects");

	/** Project this session coordinates. */
	let coordinating: string | undefined;
	/** Project and id this session is a thread of. */
	let thread: { slug: string; id: string } | undefined;
	/** The thread's last run ended; its next real action starts new work. */
	let runEnded = true;
	/** The coordinator is in the middle of a turn. */
	let busy = false;
	let turnEnd = Date.now();
	/** When the coordinator was last told something; it decides in the turn after that. */
	let toldAt = 0;
	const closing = new Set<string>();
	/** Memory as the coordinator's prompt has it; read again when the cache is lost anyway. */
	let promptMemory: string | undefined;
	let savedTools: string[] | undefined;
	let widgetText: string | undefined;
	/** Threads already announced as needing the user. */
	let announced = new Set<string>();

	// -----------------------------------------------------------------------
	// Coordinator
	// -----------------------------------------------------------------------

	const boundProject = (ctx: ExtensionContext): Project | undefined => {
		let slug: string | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== BINDING) continue;
			const { data } = entry;
			if (data && typeof data === "object" && "slug" in data && typeof data.slug === "string") slug = data.slug;
		}
		return slug === undefined ? undefined : store.get(slug);
	};

	const bind = async (ctx: ExtensionContext): Promise<void> => {
		const project = boundProject(ctx);
		thread = project ? undefined : store.findThread(ctx.sessionManager.getSessionId());
		if (thread) await pi.setActiveTools([...new Set([...pi.getActiveTools(), "project"])]);
		if (!project) {
			if (coordinating === undefined) return;
			coordinating = undefined;
			if (savedTools) await pi.setActiveTools(savedTools);
			savedTools = undefined;
			widgetText = undefined;
			ctx.ui.setWidget(WIDGET, undefined);
			await runner.markCoordinator(undefined);
			return;
		}
		coordinating = project.slug;
		promptMemory = undefined;
		await runner.markCoordinator(project.slug);
		announced = new Set(store.grouped(project.slug).get("Needs you")?.map(item => item.id));
		const session = ctx.sessionManager.getSessionFile();
		if (session && project.session !== session) store.update(project.slug, { session });
		savedTools ??= pi.getActiveTools();
		await pi.setActiveTools([...savedTools.filter(name => COORDINATOR_TOOLS[name]), "project"]);
		widgetText = undefined;
		refresh(ctx);
	};

	/** Passes on finished runs, including those from while this conversation was closed. */
	const deliver = (project: Project): void => {
		if (project.paused) return;
		const finished = store
			.threads(project.slug)
			.filter(
				item =>
					item.state !== "working" &&
					item.state !== "resolved" &&
					(item.run ?? 0) > (project.delivered?.[item.id] ?? 0) &&
					Date.now() - item.updatedAt > SETTLE_MS,
			);
		if (finished.length === 0) return;
		const runs = Object.fromEntries(finished.map(item => [item.id, item.run ?? 0]));
		// Marked before the report counts as delivered: if this omp dies in between,
		// the coordinator is asked again instead of never.
		const ids = finished.map(item => item.id);
		const waiters = store.waiters(project.slug, ids);
		const stuck = finished.filter(item => ["blocked", "waiting", "failed"].includes(item.state));
		store.oweDecision(project.slug, [...stuck, ...waiters]);
		store.update(project.slug, { delivered: { ...project.delivered, ...runs } });
		tell([...finished.map(reportText), decideText(stuck, waiters)].filter(part => part !== undefined).join("\n\n---\n\n"));
	};

	const tell = (content: string): void => {
		toldAt = Date.now();
		pi.sendMessage(
			{ customType: REPORT, content, display: true, attribution: "agent" },
			{ triggerTurn: true, deliverAs: "aside" },
		);
	};

	/** Once the coordinator rests: sends it back to what it left undecided, then closes finished tabs. */
	const tidy = (project: Project, ctx: ExtensionContext): void => {
		if (project.paused || busy || toldAt > turnEnd || Date.now() - turnEnd < IDLE_MS) return;
		const notes = store.takeUntracked(project.slug);
		if (notes !== undefined) return tell(checkText(store, project, notes));
		const copy = store.takeOversized(project.slug);
		if (copy) return tell(memoryText(store, project, copy));
		const undecided = store.takeUndecided(project.slug, turnEnd);
		if (undecided.length > 0) return tell(undecidedText(undecided));
		for (const item of store.finished(project.slug)) {
			const terminal = item.terminal as string;
			if (closing.has(terminal)) continue;
			// Tried once: a tab that will not close is the user's to deal with.
			closing.add(terminal);
			runner.close(item).then(
				() => store.patchThread(project.slug, item.id, { terminal: undefined }),
				error => ctx.ui.notify(`The tab of ${item.title} did not close: ${error}`, "warning"),
			);
		}
	};

	const refresh = (ctx: ExtensionContext): void => {
		if (coordinating === undefined) return;
		const project = store.get(coordinating);
		if (!project) return;
		deliver(project);
		tidy(project, ctx);
		const { theme } = ctx.ui;
		const groups = store.grouped(project.slug);
		const waiting = groups.get("Needs you") ?? [];
		const working = groups.get("Working") ?? [];

		for (const item of waiting) {
			if (!announced.has(item.id)) ctx.ui.notify(`${item.title} needs you: ${item.needsUser ?? item.summary ?? item.state}`, "warning");
		}
		announced = new Set(waiting.map(item => item.id));

		const counts = [
			project.paused ? theme.fg("warning", "paused") : undefined,
			waiting.length > 0 ? theme.fg("warning", `${waiting.length} need${waiting.length === 1 ? "s" : ""} you`) : undefined,
			working.length > 0 ? theme.fg("dim", `${working.length} working`) : undefined,
		].filter(part => part !== undefined);
		const rows = [
			...waiting.map(item => ({ item, mark: theme.fg("warning", "!") })),
			...working.map(item => ({ item, mark: theme.fg("dim", "•") })),
		];
		const lines = [
			[theme.fg("accent", project.name), ...counts].join(theme.fg("dim", " · ")),
			...rows
				.slice(0, WIDGET_ROWS)
				.map(({ item, mark }) => {
					const model = item.model ? ` (${modelLabel(item.model)})` : "";
					return `  ${mark} ${item.title}${theme.fg("dim", `${model}  ${item.needsUser ?? item.summary ?? ""}`)}`;
				}),
		];
		if (rows.length > WIDGET_ROWS) lines.push(theme.fg("dim", `  +${rows.length - WIDGET_ROWS} more: /project threads`));
		const text = lines.join("\n");
		if (text === widgetText) return;
		widgetText = text;
		// A rows object is cut to the terminal width; plain lines would wrap.
		ctx.ui.setWidget(WIDGET, () => ({ render: () => lines }));
	};

	/** Why the coordinator may not make this call, or undefined when it may. */
	const refusal = (slug: string, toolName: string, input: Record<string, unknown>, cwd: string): string | undefined => {
		if (!COORDINATOR_TOOLS[toolName]) return `The project coordinator has no ${toolName}. Start a thread with project op start.`;
		if (toolName !== "write") return undefined;
		const target = String(input.path ?? "");
		if (/^local:/i.test(target)) return undefined;
		const size = String(input.content ?? "").trim().length;
		if (path.resolve(cwd, target) === store.memoryFile(slug) && size > MEMORY_MAX) {
			return `Memory takes ${MEMORY_MAX} characters; this is ${size}. Leave more out.`;
		}
		const relative = path.relative(store.dir(slug), path.resolve(cwd, target));
		if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return undefined;
		return "The project coordinator writes only project files. Start a thread for anything else.";
	};

	const assertRunning = (project: Project): void => {
		if (project.paused) throw new Error("The project is paused. The user can run /project resume.");
	};

	const assertRoom = (project: Project, starting: number): void => {
		if (project.maxThreads === undefined) return;
		const working = store.grouped(project.slug).get("Working")?.length ?? 0;
		if (working + starting <= project.maxThreads) return;
		throw new Error(
			`Limit is ${project.maxThreads} threads at once; ${working} working, ${starting} requested. Start fewer now and the rest as results arrive.`,
		);
	};

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await bind(ctx);
		ctx.setInterval(() => refresh(ctx), TICK_MS);
	});

	const rebind = async (_event: unknown, ctx: ExtensionContext) => {
		if (ctx.agent.kind !== "main") return;
		await bind(ctx);
		// omp clears widgets after this event, so draw again once it has.
		ctx.setTimeout(() => {
			widgetText = undefined;
			refresh(ctx);
		}, 250);
	};
	// The terminal may go on as a shell, or as an omp outside the project.
	pi.on("session_shutdown", async () => {
		if (coordinating !== undefined) await runner.markCoordinator(undefined);
	});
	pi.on("session_compact", () => {
		promptMemory = undefined;
	});
	pi.on("session_switch", rebind);
	pi.on("session_branch", rebind);

	pi.on("before_agent_start", (event, ctx) => {
		if (coordinating !== undefined) {
			const project = store.get(coordinating);
			if (!project) return undefined;
			promptMemory ??= store.memory(project.slug);
			return { systemPrompt: [...event.systemPrompt, coordinatorPrompt(store, project, promptMemory)] };
		}
		if (!thread) return;
		// The coordinator's words come with one of these; anything else the user typed.
		const relayed = /^(Message from the project coordinator:|You are one thread of a project\.)/.test(event.prompt.trim());
		store.patchThread(thread.slug, thread.id, { kept: relayed ? undefined : true });
		// A message, not the system prompt: it stays in the transcript, so a
		// reopened thread is not briefed twice.
		const briefed = ctx.sessionManager
			.getBranch()
			.some(entry => entry.type === "custom_message" && entry.customType === THREAD_CONTEXT);
		const project = store.get(thread.slug);
		const record = store.thread(thread.slug, thread.id);
		if (briefed || !project || !record) return;
		return {
			message: {
				customType: THREAD_CONTEXT,
				content: threadContext(store, project, record),
				display: false,
				attribution: "agent",
			},
		};
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") busy = true;
		if (ctx.agent.kind !== "main" || !thread) return;
		const record = store.thread(thread.slug, thread.id);
		if (!record) return;
		const current = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
		store.saveThread(thread.slug, {
			...record,
			state: "working",
			run: (record.run ?? 0) + 1,
			pid: process.pid,
			terminal: process.env.HC_TERMINAL_ID,
			fork: undefined,
			needsUser: undefined,
			undecided: undefined,
			summary: record.state === "failed" ? undefined : record.summary,
			// Follows a /model switch the user made in the thread itself.
			model: current && !(record.model && sameModel(record.model, current)) ? current : record.model,
		});
	});

	pi.on("tool_call", (event, ctx) => {
		if (coordinating !== undefined) {
			const reason = refusal(coordinating, event.toolName, event.input as Record<string, unknown>, ctx.cwd);
			return reason ? { block: true, reason } : undefined;
		}
		if (ctx.agent.kind !== "main" || !thread || !runEnded || event.toolName === "project") return;
		// A late background result may wake a finished thread for a word or two.
		// Only real work makes the previous report stale.
		runEnded = false;
		store.patchThread(thread.slug, thread.id, { reported: undefined });
	});

	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind === "main" && !event.willContinue) {
			busy = false;
			turnEnd = Date.now();
		}
		if (ctx.agent.kind !== "main" || !thread || event.willContinue) return;
		runEnded = true;
		const last = event.messages.findLast(message => message.role === "assistant");
		const reply = last?.role === "assistant" ? last : undefined;
		const failed = reply?.stopReason === "error" || reply?.stopReason === "aborted";
		const record = store.thread(thread.slug, thread.id);
		// Resolving closes the session, and that must not undo it.
		if (!record || record.state === "resolved") return;
		// Its own background work wakes it again, so it is not finished yet.
		const waiting = !record.reported && (ctx.getAsyncJobSnapshot()?.running.length ?? 0) > 0;
		const text = reply?.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n").trim();
		store.saveThread(thread.slug, {
			...record,
			state: failed ? "failed" : waiting ? "working" : (record.reported ?? "idle"),
			summary: failed ? ((reply.stopReason === "error" && reply.errorMessage) || STOPPED) : record.summary,
			result: text && text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n[cut]` : text,
		});
	});

	// -----------------------------------------------------------------------
	// Tool
	// -----------------------------------------------------------------------

	const parameters = type({
		op: "'status' | 'start' | 'message' | 'remember' | 'forget' | 'report' | 'ask' | 'wait' | 'resolve' | 'update'",
		"threads?": type({
			title: type("string").describe("short and specific"),
			purpose: type("string").describe("what it is for, one short line; tells you later whether to reuse it"),
			"brief?": type("string").describe("outcome, constraints, how it knows it is done; needed unless it waits"),
			"on?": type("string[]").describe("ids or titles of threads that have to deliver first; it is listed but not started"),
			"folder?": type("string").describe("where to work; default the project folder"),
			"model?": "string",
		}).array(),
		"text?": type("string").describe("message, note, note to forget, what the user has to do, or report summary"),
		"state?": type("'review' | 'blocked' | 'waiting' | 'done'").describe(
			"review: something to look at; blocked: needs an answer or decision; waiting: another thread has to deliver first, say which and what; done: nothing left",
		),
		"on?": type("string[]").describe("ids of the threads it waits on"),
		"purpose?": type("string").describe("what the thread is for, one short line"),
		"link?": type("string").describe("pull request URL, branch or file to look at"),
		"thread?": type("string").describe("thread id"),
		"model?": type("string").describe("opus, astra, neon or any omp model, optionally with :effort"),
		"goal?": "string",
		"instructions?": "string",
		"maxThreads?": "number",
	});

	pi.registerTool({
		name: "project",
		label: "Project",
		description: `Read and change the state of the project this session belongs to.
- status: every thread and what it is for
- start (coordinator only): start \`threads\`; returns at once, reports arrive on their own. One with \`on\` is only put on the list and starts when you message it
- message (coordinator only): send \`text\` to \`thread\`, reopening it if needed; \`model\` moves it to another model
- remember / forget (coordinator only): add one short note to project memory, or drop the notes containing \`text\`
- report (threads only): \`state\` + one-line \`text\` + optional \`link\`, before your final message
- resolve (coordinator only): stop \`thread\` and take it off the list
- wait (coordinator only): \`thread\` goes on when the threads in \`on\` have delivered
- ask (coordinator only): \`thread\` needs the user; \`text\` says what they have to do
- update (coordinator only): change \`goal\`, \`instructions\` (replaces them all), \`model\` for new threads or \`maxThreads\` (0 = no limit); with \`thread\`, that thread's \`purpose\``,
		parameters,
		defaultInactive: true,
		loadMode: "essential",
		approval: args => {
			const { op } = args as typeof parameters.infer;
			return op === "start" || op === "message" ? "exec" : "read";
		},
		async execute(_id, params: typeof parameters.infer, _signal, _onUpdate, ctx) {
			const slug = coordinating ?? thread?.slug;
			const project = slug === undefined ? undefined : store.get(slug);
			if (slug === undefined || !project) throw new Error("This session belongs to no project.");
			const say = (text: string) => ({ content: [{ type: "text" as const, text }] });
			const coordinatorOnly = () => {
				if (coordinating === undefined) throw new Error(`Only the coordinator can ${params.op}.`);
			};

			switch (params.op) {
				case "status":
					return say(statusText(store, project));
				case "start": {
					coordinatorOnly();
					assertRunning(project);
					if (!params.threads?.length) throw new Error("start needs threads.");
					const requests = params.threads.map(({ brief = "", on = [], ...item }) => {
						if (!brief.trim() && on.length === 0) throw new Error(`${item.title} needs a brief, or \`on\` if it has to wait.`);
						const model = item.model ? resolveModel(item.model, ctx) : undefined;
						return { ...item, brief, on, purpose: purposeLine(item.purpose), model };
					});
					const starting = requests.filter(item => item.on.length === 0);
					assertRoom(project, starting.length);
					const outcome = await runner.start(project, starting);
					// After the others, which they may wait on.
					for (const { brief, on, ...item } of requests) {
						if (on.length === 0) continue;
						try {
							const planned = runner.plan(project, item, on);
							outcome.push(
								`On the list, not started: ${planned.id}, waits on ${planned.waitingOn?.join(", ")}.${brief ? " Its brief was not kept; write it when you start it." : ""}`,
							);
						} catch (error) {
							outcome.push(`Not on the list: ${item.title}: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					refresh(ctx);
					return say(outcome.join("\n"));
				}
				case "message": {
					coordinatorOnly();
					assertRunning(project);
					if (!params.thread || !params.text) throw new Error("message needs thread and text.");
					const model = params.model ? resolveModel(params.model, ctx) : undefined;
					// Before it is sent: from then on the thread writes its own record.
					store.decide(slug, params.thread);
					await runner.message(project, params.thread, params.text, model);
					refresh(ctx);
					return say("Sent. Its report arrives on its own.");
				}
				case "remember":
					if (coordinating === undefined) {
						throw new Error("The coordinator alone writes project memory. If threads on other jobs need this, say so in your final message.");
					}
					store.remember(slug, params.text ?? "");
					return say("Remembered.");
				case "forget": {
					coordinatorOnly();
					const removed = store.forget(slug, params.text ?? "");
					return say(removed.length > 0 ? `Forgot:\n${removed.join("\n")}` : "No note contains that text.");
				}
				case "report": {
					if (!thread) throw new Error("Only threads report.");
					if (!params.state || !params.text) throw new Error("report needs state and text.");
					store.patchThread(slug, thread.id, {
						reported: params.state,
						summary: params.text.replace(/\s+/g, " ").trim(),
						link: params.link,
					});
					// Work done before this call must not clear it.
					runEnded = false;
					return say("Reported. Finish with your final message.");
				}
				case "wait": {
					coordinatorOnly();
					const { thread: waiting, on = [] } = params;
					if (!waiting || on.length === 0) throw new Error("wait needs thread and on.");
					const all = store.threads(slug);
					const unknown = [waiting, ...on].filter(id => !all.some(item => item.id === id));
					if (unknown.length > 0) throw new Error(`No thread ${unknown.join(", ")}. Threads: ${all.map(item => item.id).join(", ")}`);
					if (on.includes(waiting)) throw new Error("A thread cannot wait on itself.");
					store.decide(slug, waiting, { waitingOn: [...new Set(on)] });
					refresh(ctx);
					const awaited = all.filter(item => on.includes(item.id));
					const still = awaited.filter(item => item.state !== "working" && !item.waitingOn?.length).map(item => item.id);
					const circle = awaited.filter(item => item.state !== "working" && item.waitingOn?.includes(waiting)).map(item => item.id);
					return say(
						[
							"Saved. You are told when one of them reports.",
							still.length > 0 ? `Not working now, so they deliver only if you message them: ${still.join(", ")}.` : undefined,
							circle.length > 0 ? `They wait on each other: ${circle.join(", ")}. One has to go first.` : undefined,
						]
							.filter(Boolean)
							.join("\n"),
					);
				}
				case "ask": {
					coordinatorOnly();
					const needsUser = params.text?.replace(/\s+/g, " ").trim();
					if (!params.thread || !needsUser) throw new Error("ask needs thread and text.");
					const state = store.thread(slug, params.thread)?.state;
					if (state === "working" || state === "resolved") {
						throw new Error(`${params.thread} is ${state}. Ask the user here instead.`);
					}
					store.decide(slug, params.thread, { needsUser });
					refresh(ctx);
					return say("Marked as needing the user. Ask them in your reply too.");
				}
				case "resolve": {
					coordinatorOnly();
					const id = params.thread ?? "";
					await runner.resolve(project, id);
					const waiters = store.waiters(slug, [id]);
					store.oweDecision(slug, waiters);
					refresh(ctx);
					if (waiters.length === 0) return say("Resolved.");
					return say(`Resolved. These waited on it, so decide how they go on:\n${waiters.map(threadLine).join("\n")}`);
				}
				case "update": {
					coordinatorOnly();
					if (params.thread) {
						const purpose = purposeLine(params.purpose ?? "");
						if (!store.patchThread(slug, params.thread, { purpose })) throw new Error(`No thread "${params.thread}".`);
						return say("Updated.");
					}
					if (params.instructions !== undefined) store.setInstructions(slug, params.instructions);
					const patch: Partial<Project> = {};
					if (params.model !== undefined) patch.model = resolveModel(params.model, ctx);
					if (params.goal !== undefined) patch.goal = params.goal.trim() || undefined;
					if (params.maxThreads !== undefined) {
						patch.maxThreads = params.maxThreads >= 1 ? Math.floor(params.maxThreads) : undefined;
					}
					store.update(slug, patch);
					refresh(ctx);
					return say("Updated. New threads start with it; running ones do not see it.");
				}
			}
		},
	});

	// -----------------------------------------------------------------------
	// Command
	// -----------------------------------------------------------------------

	const create = async (name: string, ctx: ExtensionCommandContext) => {
		const chosen = name || (await ctx.ui.input("Project name", "One stream of work you will keep adding to"));
		if (!chosen?.trim()) return;
		const project = store.create(chosen, ctx.cwd);
		if ((await ctx.newSession()).cancelled) {
			// Nothing refers to it yet, so a cancelled start leaves no trace.
			fs.rmSync(store.dir(project.slug), { recursive: true });
			return;
		}
		pi.appendEntry(BINDING, { slug: project.slug });
		await pi.setSessionName(project.name);
		await bind(ctx);
		ctx.ui.notify(`${project.name} is ready. Describe the work, or set standing rules with /project instructions.`, "info");
	};

	const open = async (name: string, ctx: ExtensionCommandContext) => {
		const projects = store.list();
		let project = name ? projects.find(item => item.slug === name || item.name === name) : undefined;
		if (name && !project) return ctx.ui.notify(`No project "${name}".`, "error");
		if (!project) {
			const visible = projects.filter(item => !item.archived);
			if (visible.length === 0) return ctx.ui.notify("No projects yet: /project new <name>", "info");
			const options = visible.map(item => ({ label: item.slug, description: item.goal ?? item.cwd }));
			const picked = await ctx.ui.select("Open project", options);
			project = visible.find(item => item.slug === picked);
			if (!project) return;
		}
		if (project.slug === coordinating) return ctx.ui.notify(`${project.name} is already open.`, "info");
		if (!project.session || !fs.existsSync(project.session)) {
			// The conversation was deleted; the project's own files were not.
			if ((await ctx.newSession()).cancelled) return;
			pi.appendEntry(BINDING, { slug: project.slug });
			await pi.setSessionName(project.name);
			await bind(ctx);
		} else if (project.cwd === ctx.cwd) {
			if ((await ctx.switchSession(project.session)).cancelled) return;
		} else {
			// Extensions may not switch across directories; the built-in command may.
			ctx.ui.setEditorText(`/resume ${path.basename(project.session, ".jsonl").split("_").at(-1)}`);
			ctx.ui.notify(`${project.name} lives in ${project.cwd}. Press Enter to move there.`, "info");
		}
		if (project.archived) store.update(project.slug, { archived: undefined });
	};

	const pickModel = async (ctx: ExtensionCommandContext, current?: string): Promise<string | undefined> => {
		const other = "Other";
		const options = [
			...Object.entries(MODELS).map(([label, selector]) => ({ label, description: selector })),
			{ label: other, description: "any name from `omp models`, with an optional :effort" },
		];
		const picked = await ctx.ui.select(current ? `Model (now ${modelLabel(current)})` : "Model", options);
		const spec = picked === other ? await ctx.ui.input("Model") : picked;
		return spec?.trim() ? resolveModel(spec, ctx) : undefined;
	};

	const browse = async (slug: string, ctx: ExtensionCommandContext) => {
		const threads = [...store.grouped(slug)].flatMap(([group, items]) => items.map(item => ({ group, item })));
		if (threads.length === 0) return ctx.ui.notify("No threads yet.", "info");
		const picked = await ctx.ui.select(
			"Threads",
			threads.map(({ group, item }) => ({
				label: item.id,
				description: [group, item.model && modelLabel(item.model), item.purpose, item.summary, item.link].filter(Boolean).join(" · "),
			})),
		);
		const item = threads.find(entry => entry.item.id === picked)?.item;
		const project = store.get(slug);
		if (!item || !project) return;
		const toggle = item.state === "resolved" ? "Put back on the list" : "Take off the list";
		const action = await ctx.ui.select(item.title, ["Message", "Change model", toggle]);
		if (action === "Message") {
			assertRunning(project);
			const text = await ctx.ui.input(`Message to ${item.title}`);
			if (text?.trim()) await runner.message(project, item.id, text.trim());
		} else if (action === "Change model") {
			const model = await pickModel(ctx, item.model);
			if (!model) return;
			await runner.setModel(project, item.id, model);
			ctx.ui.notify(`${item.title} continues on ${modelLabel(model)} when next messaged`, "info");
		} else if (action === toggle && item.state === "resolved") {
			store.patchThread(slug, item.id, { state: "idle" });
		} else if (action === toggle) {
			await runner.resolve(project, item.id);
		}
		refresh(ctx);
	};

	const purge = async (project: Project, ctx: ExtensionCommandContext) => {
		ctx.ui.notify(`Looking at the working copies of ${project.name}…`, "info");
		const copies = (await runner.worktrees.survey(project.slug)).sort((a, b) => b.kilobytes - a.kilobytes);
		const total = (items: typeof copies) => sizeText(items.reduce((sum, item) => sum + item.kilobytes, 0));
		const count = (items: typeof copies) => `${items.length} working ${items.length === 1 ? "copy" : "copies"}`;
		const line = (item: (typeof copies)[number]) =>
			`  ${sizeText(item.kilobytes)}  ${item.thread}/${path.basename(item.worktree)}${item.keep ? `: ${item.keep}` : ""}`;
		const going = copies.filter(item => !item.keep);
		const staying = copies.filter(item => item.keep);
		const kept = staying.length > 0 ? `Staying (${total(staying)}):\n${staying.map(line).join("\n")}` : "";
		if (going.length === 0) return ctx.ui.notify(`Nothing to remove.\n${kept}`.trim(), "info");
		const question = `${going.map(line).join("\n")}\n\nBranches and conversations stay; messaging a thread puts its copy back.\n\n${kept}`;
		if (!(await ctx.ui.confirm(`Remove ${count(going)}, ${total(going)}?`, question.trim()))) return;
		const removed: typeof copies = [];
		const problems: string[] = [];
		for (const item of going) {
			const problem = await runner.worktrees.remove(project.slug, item);
			if (problem) problems.push(`${item.thread}: ${problem}`);
			else removed.push(item);
		}
		ctx.ui.notify([`Removed ${count(removed)}, ${total(removed)}.`, ...problems].join("\n"), problems.length ? "warning" : "info");
	};

	const manage = async (command: string, args: string, project: Project, ctx: ExtensionCommandContext) => {
		const { slug } = project;
		switch (command) {
			case "threads":
				return browse(slug, ctx);
			case "check":
				return tell(checkText(store, project));
			case "instructions": {
				const text = await ctx.ui.editor("Project instructions (new threads start with these)", store.instructions(slug));
				if (text !== undefined) store.setInstructions(slug, text);
				return;
			}
			case "memory": {
				const file = store.memoryFile(slug);
				const before = fs.readFileSync(file, "utf8");
				const text = await ctx.ui.editor("Project memory", before);
				if (text === undefined || text === before) return;
				// The coordinator may add notes while the editor is open; keep them.
				const added = fs.readFileSync(file, "utf8").slice(before.length);
				fs.writeFileSync(file, `${text.trimEnd()}\n${added}`);
				promptMemory = undefined;
				return;
			}
			case "goal": {
				const goal = args || (await ctx.ui.input("Goal", project.goal));
				if (goal !== undefined) store.update(slug, { goal: goal.trim() || undefined });
				return;
			}
			case "folder": {
				const folder = path.resolve(ctx.cwd, args.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
				if (!args || !fs.existsSync(folder)) return ctx.ui.notify(`No such folder: ${args || "(none given)"}`, "error");
				store.update(slug, { folders: [...new Set([...project.folders, folder])] });
				return ctx.ui.notify(`New threads can use ${folder}`, "info");
			}
			case "model": {
				const model = args ? resolveModel(args, ctx) : await pickModel(ctx, project.model ?? DEFAULT_MODEL);
				if (!model) return;
				store.update(slug, { model });
				return ctx.ui.notify(`New threads run on ${modelLabel(model)}`, "info");
			}
			case "limit": {
				const limit = args === "off" ? undefined : Number(args);
				if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
					return ctx.ui.notify("Usage: /project limit <n|off>", "error");
				}
				store.update(slug, { maxThreads: limit });
				return ctx.ui.notify(limit ? `At most ${limit} threads at once` : "No thread limit", "info");
			}
			case "purge":
				return purge(project, ctx);
			case "pause":
				await runner.stopWorking(store.update(slug, { paused: true }));
				ctx.ui.notify("Paused: /project resume lifts it", "info");
				return refresh(ctx);
			case "archive":
				store.update(slug, { archived: true });
				await Promise.all(store.threads(slug).map(item => runner.close(item)));
				ctx.ui.notify(`Archived: /project open ${slug}`, "info");
				return refresh(ctx);
			case "resume":
				store.update(slug, { paused: undefined });
				return refresh(ctx);
		}
	};

	pi.registerCommand("project", {
		description: "One conversation that runs work in parallel threads",
		getArgumentCompletions: prefix => {
			const opening = /^open\s+(.*)$/.exec(prefix);
			if (opening) {
				return store
					.list()
					.filter(item => item.slug.startsWith(opening[1] ?? ""))
					.map(item => ({ value: `open ${item.slug}`, label: item.slug, description: item.goal ?? item.cwd }));
			}
			if (prefix.startsWith("model ")) {
				return Object.entries(MODELS)
					.filter(([name]) => name.startsWith(prefix.slice(6)))
					.map(([name, selector]) => ({ value: `model ${name}`, label: name, description: selector }));
			}
			return Object.entries(SUBCOMMANDS)
				.filter(([name]) => name.startsWith(prefix))
				.map(([name, description]) => ({ value: name, label: name, description }));
		},
		handler: async (args, ctx) => {
			const [command = "", ...rest] = args.trim().split(/\s+/);
			const tail = rest.join(" ");
			try {
				if (command === "new") return await create(tail, ctx);
				if (command === "open") return await open(tail, ctx);
				if (command === "") return coordinating === undefined ? await open("", ctx) : await browse(coordinating, ctx);
				if (!(command in SUBCOMMANDS)) {
					return ctx.ui.notify(`Unknown: ${command}. Try ${Object.keys(SUBCOMMANDS).join(", ")}.`, "error");
				}
				if (command === "purge" && tail) {
					const named = store.get(tail);
					return named ? await purge(named, ctx) : ctx.ui.notify(`No project "${tail}".`, "error");
				}
				const project = coordinating === undefined ? undefined : store.get(coordinating);
				if (!project) return ctx.ui.notify("Open a project first: /project open", "error");
				await manage(command, tail, project, ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
