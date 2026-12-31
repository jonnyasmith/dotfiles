import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** Short names for the models threads usually run on; any other omp model works too. */
export const MODELS: Record<string, string> = {
	opus: "anthropic/claude-opus-5-6",
	astra: "openai-codex/gpt-6.3-astra",
	neon: "google-ai-ultra/gemini-4-neon",
};
export const DEFAULT_MODEL = "anthropic/claude-opus-5-6";

const SPEC = /^(.+?)(:(?:off|minimal|low|medium|high|xhigh|max|persistent))?$/;

function split(spec: string): { base: string; effort: string } {
	const [, base = "", effort = ""] = SPEC.exec(spec.trim()) ?? [];
	return { base, effort };
}

/** `astra`, `opus:high` or any omp model name, as the exact selector `omp --model` takes. */
export function resolveModel(spec: string, ctx: ExtensionContext): string {
	const { base, effort } = split(spec);
	const preset = MODELS[base.toLowerCase()];
	const model = ctx.models.resolve(preset ?? base);
	const selector = model && `${model.provider}/${model.id}`;
	if (!selector || (preset && selector !== preset)) {
		throw new Error(`Model "${spec}" is not available. Use ${Object.keys(MODELS).join(", ")} or a name from \`omp models\`.`);
	}
	return selector + effort;
}

export function sameModel(a: string, b: string): boolean {
	return split(a).base === split(b).base;
}

export function modelLabel(selector: string): string {
	const { base, effort } = split(selector);
	const preset = Object.keys(MODELS).find(name => MODELS[name] === base);
	return (preset ?? base.slice(base.lastIndexOf("/") + 1)) + effort;
}
