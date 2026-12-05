// pi shows the newest Gemini Neon and Hydrogen that `agy` offers, by their own names
// ("gemini-4-neon", "Gemini 4 Neon"). The list comes from the catalog `agy` reported last.
// A turn runs the model it names. When `agy` no longer offers that version, the turn runs
// the newest of the same family, so a Gemini release never breaks a session.

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// pi offers only medium and high thinking for Gemini.
const THINKING = { off: null, minimal: null, low: null, medium: "medium", high: "high", xhigh: null, max: null };
const LEVELS = ["low", "medium", "high", "xhigh"];

export const FAMILIES = ["neon", "hydrogen"];
/** Before `agy` reported any catalog, for example on a new computer. */
const FIRST_VERSION = "4";

/** The models pi shows: the newest of each family in the catalog. */
export function listModels(catalog: readonly string[] | undefined) {
	return FAMILIES.map((family) => {
		let id = `gemini-${FIRST_VERSION}-${family}`;
		try {
			if (catalog) id = resolveModel(family, catalog);
		} catch {}
		return {
			id,
			name: displayName(id),
			reasoning: true,
			thinkingLevelMap: THINKING,
			input: ["text", "image"] as ("text" | "image")[],
			contextWindow: 1_048_576,
			maxTokens: 65_536,
			cost: ZERO_COST,
		};
	});
}

/** "gemini-4-neon" as Google writes it: "Gemini 4 Neon". */
export function displayName(id: string): string {
	return id
		.split("-")
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

/** The model a turn runs: the one pi names when `agy` offers it, else the newest of its family. */
export function chooseModel(piModel: string, catalog: readonly string[]): string {
	if (catalog.includes(piModel)) return piModel;
	const family = /^gemini-[\d.]+-([a-z]+)$/.exec(piModel)?.[1] ?? piModel;
	return resolveModel(family, catalog);
}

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

