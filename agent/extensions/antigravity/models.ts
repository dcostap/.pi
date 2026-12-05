// pi shows one model per Gemini family ("neon", "hydrogen"). Each turn runs the newest
// version of that family that `agy` offers, so a new Gemini release needs no change here
// and sessions keep their model.

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const THINKING = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
const LEVELS = ["low", "medium", "high", "xhigh"];

export const FAMILIES = [
	{ id: "neon", name: "Gemini Neon" },
	{ id: "hydrogen", name: "Gemini Hydrogen" },
];

export const MODELS = FAMILIES.map((family) => ({
	id: family.id,
	name: family.name,
	reasoning: true,
	thinkingLevelMap: THINKING,
	input: ["text", "image"] as ("text" | "image")[],
	contextWindow: 1_048_576,
	maxTokens: 65_536,
	cost: ZERO_COST,
}));

/** The values `agy` offers for one config option (`model`, `thought_level`, …). */
export function offered(configOptions: unknown, id: string): string[] | undefined {
	if (!Array.isArray(configOptions)) return undefined;
	const option = configOptions.find((item: any) => item?.id === id || item?.category === id);
	if (!option || !Array.isArray(option.options)) return undefined;
	return option.options.map((item: any) => (typeof item === "string" ? item : item?.value)).filter((value: unknown): value is string => typeof value === "string");
}

/**
 * The newest `gemini-<version>-<family>` in the catalog. Only exact family names count:
 * no other family, no suffix. Throws when there is none, or when two names share the
 * newest version, because then the choice is not clear.
 */
export function resolveModel(family: string, catalog: readonly string[]): string {
	const pattern = new RegExp(`^gemini-(\\d+(?:\\.\\d+)*)-${family}$`);
	const found = catalog.flatMap((id) => {
		const match = pattern.exec(id);
		return match ? [{ id, version: match[1].split(".").map(Number) }] : [];
	});
	if (found.length === 0) throw new Error(`Antigravity offers no Gemini ${family} model now (it offers: ${catalog.join(", ") || "nothing"}).`);
	const compare = (a: number[], b: number[]) => {
		for (let i = 0; i < Math.max(a.length, b.length); i++) {
			const diff = (a[i] ?? 0) - (b[i] ?? 0);
			if (diff !== 0) return diff;
		}
		return 0;
	};
	found.sort((a, b) => compare(b.version, a.version));
	if (found.length > 1 && compare(found[0].version, found[1].version) === 0) {
		throw new Error(`Antigravity offers more than one newest Gemini ${family} model (${found[0].id}, ${found[1].id}). Nothing was sent.`);
	}
	return found[0].id;
}

/** The requested thinking level, or the nearest one `agy` offers (lower first). */
export function pickThinking(requested: string, levels: readonly string[] | undefined): string | undefined {
	if (!levels || levels.length === 0) return requested;
	if (levels.includes(requested)) return requested;
	const at = LEVELS.indexOf(requested);
	for (let i = at - 1; i >= 0; i--) if (levels.includes(LEVELS[i])) return LEVELS[i];
	for (let i = at + 1; i < LEVELS.length; i++) if (levels.includes(LEVELS[i])) return LEVELS[i];
	return undefined;
}

