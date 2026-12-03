import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { linkFile, linkUrl } from "../../_shared/file-links.ts";
import { markdownPreview } from "../../_shared/markdown-preview.ts";
import { Type } from "typebox";
import { loadConfig } from "./config.ts";
import { ConcurrencyLimiter } from "./concurrency-limiter.ts";
import { crawlWithFirecrawl, getFirecrawlClient, getFirecrawlCreditUsage, searchWithFirecrawl } from "./firecrawl.ts";
import { join } from "node:path";
import { makeArtifactDir, preview, saveJson, saveText, truncate } from "./utils.ts";

function oneLine(value: unknown, max = 90): string {
	const text = String(value || "").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function renderLine(text: string, theme: any, context: any) {
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	component.setText(text);
	return component;
}

function getSearchEntries(result: any): any[] {
	return [
		...(Array.isArray(result?.web) ? result.web : []),
		...(Array.isArray(result?.news) ? result.news : []),
		...(Array.isArray(result?.images) ? result.images : []),
		...(Array.isArray(result?.data) ? result.data : []),
		...(Array.isArray(result?.results) ? result.results : []),
	];
}

function entryTitle(entry: any): string {
	return entry?.title || entry?.metadata?.title || entry?.url || entry?.metadata?.sourceURL || "Untitled";
}

function clickableUrl(url: unknown, max = 88): string {
	const fullUrl = String(url || "").trim();
	if (!fullUrl) return "";
	return linkUrl(`↗ ${oneLine(fullUrl, max)}`, fullUrl);
}

function textOutput(result: any): string {
	return (result?.content || [])
		.filter((block: any) => block?.type === "text")
		.map((block: any) => String(block.text || "").replace(/\r/g, ""))
		.filter(Boolean)
		.join("\n");
}


function renderErrorResult(result: any, theme: any, context: any): Text | undefined {
	if (!context.isError && !result?.isError) return undefined;
	const message =
		result?.details?.error ||
		result?.error?.message ||
		result?.error ||
		textOutput(result) ||
		"Tool failed";
	return renderLine(`${theme.fg("error", "✗ Error:")} ${theme.fg("toolOutput", oneLine(message, 300))}`, theme, context);
}

function renderToolOutputBlock(output: string, expanded: boolean, theme: any, maxLines = 10): string {
	const trimmed = output.trim();
	if (!trimmed) return "";
	const lines = trimmed.split("\n");
	const displayLines = expanded ? lines : lines.slice(0, maxLines);
	let text = `\n\n${theme.fg("success", "Result:")}\n${theme.fg("toolOutput", displayLines.join("\n"))}`;
	const remaining = lines.length - displayLines.length;
	if (remaining > 0) {
		text += theme.fg("muted", `\n... (${remaining} more lines, ${lines.length} total, Ctrl+O to expand)`);
	}
	return text;
}

/** Plain text with Markdown sections between. */
function mixedView(expanded: boolean, theme: any, context: any) {
	const view = new Container();
	let afterMarkdown = false;
	return {
		view,
		text(value: string) {
			// Plain text segments start with a line break. After a section, a Text row already starts a new line.
			const text = afterMarkdown ? value.replace(/^\n/, "") : value;
			if (text) view.addChild(new Text(text, 0, 0));
		},
		markdown(body: string) {
			view.addChild(markdownPreview(body.trim(), expanded, theme, context.keyHint, 10));
			afterMarkdown = true;
		},
	};
}

/** The page content that the agent got, when the extractor produced Markdown. */
function markdownContent(output: string, d: any): string | undefined {
	const markdown = d.method === "jina" || d.method === "firecrawl" || d.extractor === "defuddle" || d.extractor === "turndown";
	const label = { content: "Extracted content", preview: "Extracted content preview" }[d.outputMode as string];
	if (!markdown || !label) return undefined;
	const start = output.indexOf(`\n${label}:\n\n`);
	const end = output.lastIndexOf("\nArtifacts:");
	if (start < 0 || end < start) return undefined;
	return output.slice(start + label.length + 4, end);
}

function githubPayloadKind(details: any): { label: string; note: string } {
	if (details.strategy !== "github-checkout") {
		return { label: "GitHub API data", note: "The agent received the data shown below from the GitHub API." };
	}
	return details.contentKind === "text"
		? { label: "file from local checkout", note: "The agent received the file text and the local checkout path." }
		: { label: "local checkout", note: "The agent received the local checkout path and a listing. It explores the files with its own tools." };
}

function renderGitHubInjectedBlock(output: string, expanded: boolean, theme: any): string {
	const trimmed = output.trim();
	if (!trimmed) return "";
	const totalLines = trimmed.split("\n").length;
	const totalChars = trimmed.length;
	const maxChars = expanded ? 12000 : 2400;
	const maxLines = expanded ? 160 : 14;
	const byChars = totalChars > maxChars ? truncate(trimmed, maxChars) : trimmed;
	const lines = byChars.split("\n");
	const displayLines = lines.slice(0, maxLines);
	let displayed = displayLines.join("\n");
	const lineTruncated = lines.length > displayLines.length;
	const charTruncated = totalChars > maxChars;
	if (lineTruncated || charTruncated) {
		const hint = expanded
			? `display truncated (${totalLines} lines, ${totalChars} chars in injected payload)`
			: `display truncated (${totalLines} lines, ${totalChars} chars in injected payload, Ctrl+O to expand)`;
		displayed += `\n... (${hint})`;
	}
	return `\n\n${theme.fg("success", "Injected to agent:")}\n${theme.fg("toolOutput", displayed)}`;
}

function githubPreviewOnly(output: string): string {
	const markers = ["\nAnswer:\n", "\nNote:\n", "\nArtifacts:"];
	const end = markers
		.map((marker) => output.indexOf(marker))
		.filter((index) => index >= 0)
		.sort((a, b) => a - b)[0];
	return end === undefined ? output : output.slice(0, end);
}

export default function (pi: ExtensionAPI) {
	const config = loadConfig();
	// Check credits at use time, before each paid request, not during startup.
	const firecrawlConfigured = Boolean(config.firecrawlApiKey);
	const fetchLimiter = new ConcurrencyLimiter(config.maxConcurrentFetches);
	let fetchModulePromise: Promise<typeof import("./fetch-url.ts")> | undefined;

	if (firecrawlConfigured) {
		pi.registerCommand("firecrawl-credits", {
			description: "Show the Firecrawl credit balance and safety reserve",
			handler: async (_args, ctx) => {
				const client = await getFirecrawlClient(config);
				if (!client) return;
				try {
					const usage = await getFirecrawlCreditUsage(client);
					const reset = usage.billingPeriodEnd
						? new Date(usage.billingPeriodEnd).toLocaleString()
						: "unknown";
					ctx.ui.notify(
						`Firecrawl: ${usage.remainingCredits}/${usage.planCredits} credits. ` +
						`Billable requests stop at ${config.firecrawlMinimumCredits}. Reset: ${reset}.`,
						usage.remainingCredits <= config.firecrawlMinimumCredits ? "warning" : "info",
					);
				} catch {
					ctx.ui.notify("Could not check Firecrawl credits.", "error");
				}
			},
		});
	}

	pi.registerTool({
		name: "fetch_url",
		label: "Fetch URL",
		description:
			"Fetch one specific URL with local extraction first, focused-question answering from the fetched payload, direct GitHub raw/blob fetching, local checkouts for GitHub repository and tree URLs, and remote fallback when needed. Oversized pages are summarized and stable artifacts are saved locally.",
		promptSnippet: "Fetch a specific URL/page/PDF, answer a focused question about it, or put an external GitHub repository on disk to explore it locally.",
		promptGuidelines: [
			"Use fetch_url when the user gives a specific URL or asks to inspect one exact page.",
			"When several URLs are worth fetching, batch 2-4 independent fetch_url calls in parallel; don't fetch whole result lists by default.",
			"To explore an external GitHub repository, fetch its root or tree URL once. fetch_url puts a checkout on disk and returns its path. Then use read, rg and ls in that folder, not more fetch_url calls.",
			"fetch_url does not answer a prompt for a GitHub repository or tree URL. Explore the checkout yourself. To read one GitHub file without a checkout, fetch its blob or raw URL.",
			"Do not edit files in a fetch_url checkout. If the user wants to modify a GitHub repo, clone it into the workspace with git.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "The URL to fetch" }),
			prompt: Type.Optional(Type.String({ description: "Optional focused question about the fetched page or file. Not used for GitHub repository or tree URLs." })),
		}),
		renderCall(args, theme, context) {
			const label = theme.fg("toolTitle", theme.bold("fetch_url"));
			const url = theme.fg("accent", oneLine(args.url));
			const prompt = args.prompt ? theme.fg("dim", ` · prompt: ${oneLine(args.prompt, 70)}`) : "";
			return renderLine(`${label} ${url}${prompt}`, theme, context);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) {
				const status = oneLine(textOutput(result) || result?.details?.status || "fetch_url running…", 180);
				return renderLine(theme.fg("warning", status), theme, context);
			}
			const errorResult = renderErrorResult(result, theme, context);
			if (errorResult) return errorResult;
			const d = result.details || {};
			const rows = mixedView(expanded, theme, context);
			let text = theme.fg("success", "✓");
			const markdown = (label: string, body: string) => {
				rows.text(`${text}\n\n${theme.fg("success", label)}`);
				text = "";
				rows.markdown(body);
			};
			if (d.method) text += ` ${theme.fg("muted", d.method)}`;
			if (d.method === "github") {
				const output = textOutput(result);
				const payload = githubPayloadKind(d);
				if (d.owner && d.repo) text += `\n${theme.fg("success", "Repository:")} ${theme.fg("accent", `${d.owner}/${d.repo}`)}`;
				if (d.ref) text += `\n${theme.fg("success", "Ref:")} ${theme.fg("dim", String(d.ref))}`;
				if (d.localPath) text += `\n${theme.fg("success", "Local path:")} ${linkFile(theme.fg("dim", String(d.localPath)), String(d.localPath), context.cwd)}`;
				if (d.requestedPath) text += `\n${theme.fg("success", "Requested path:")} ${theme.fg("dim", String(d.requestedPath))}`;
				text += `\n${theme.fg("success", "Payload:")} ${theme.fg("accent", payload.label)}`;
				text += `\n${theme.fg("muted", payload.note)}`;
				if (d.answer) markdown("Answer:", String(d.answer));
				if (d.contentTruncated) text += `\n${theme.fg("warning", "Content:")} ${theme.fg("muted", "bounded before answer processing")}`;
				text += renderGitHubInjectedBlock(githubPreviewOnly(output), expanded, theme);
				if (d.artifactDir) text += `\n\n${theme.fg("success", "Artifact directory:")} ${linkFile(theme.fg("dim", String(d.artifactDir)), String(d.artifactDir), context.cwd)}`;
				if (d.files && Object.keys(d.files).length > 0) {
					text += `\n${theme.fg("success", "Artifacts:")}`;
					for (const [key, value] of Object.entries(d.files)) {
						if (value) text += `\n- ${key}: ${linkFile(theme.fg("dim", String(value)), String(value), context.cwd)}`;
					}
				}
				rows.text(text);
				return rows.view;
			}
			if (d.qualityReason || d.quality) {
				const quality = d.quality === "OK" ? theme.fg("success", "OK") : d.quality ? theme.fg("warning", String(d.quality)) : "";
				text += `\n${theme.fg("success", "Quality:")} ${quality}${d.qualityReason ? ` — ${String(d.qualityReason).trim()}` : ""}`;
			}
			if (d.strategy) {
				const timing = [
					typeof d.fetchMs === "number" ? `fetch ${d.fetchMs}ms` : "",
					typeof d.extractMs === "number" ? `extract ${d.extractMs}ms` : "",
				].filter(Boolean).join(" · ");
				const status = typeof d.status === "number" ? ` · HTTP ${d.status}` : "";
				text += `\n${theme.fg("success", "Strategy:")} ${theme.fg("accent", String(d.strategy))}${status}${timing ? ` · ${theme.fg("dim", timing)}` : ""}`;
			}
			if (d.adapterId && d.adapterId !== "default") {
				text += `\n${theme.fg("success", "Adapter:")} ${theme.fg("accent", String(d.adapterId))}`;
				if (d.rewritten && d.fetchUrl) text += `\n${theme.fg("success", "Fetch target:")} ${theme.fg("dim", String(d.fetchUrl))}`;
			}
			if (expanded && Array.isArray(d.diagnostics?.attempts) && d.diagnostics.attempts.length > 0) {
				text += `\n${theme.fg("success", "Attempts:")}`;
				for (const attempt of d.diagnostics.attempts) {
					const parts = [
						attempt.strategy,
						typeof attempt.status === "number" ? `HTTP ${attempt.status}` : "",
						typeof attempt.fetchMs === "number" ? `${attempt.fetchMs}ms` : "",
						attempt.quality || "",
					].filter(Boolean);
					text += `\n- ${theme.fg(attempt.error ? "warning" : "dim", parts.join(" · "))}`;
					if (attempt.error) text += theme.fg("muted", ` — ${oneLine(attempt.error, 120)}`);
				}
			}
			if (d.method === "direct" && d.extractor) {
				text += `\n${theme.fg("success", "Extractor:")} ${theme.fg("accent", String(d.extractor))}`;
				if (d.extractorError) text += theme.fg("muted", ` — Defuddle fallback: ${oneLine(d.extractorError, 100)}`);
			}
			if (d.youtubeTranscriptStatus === "used") text += `\n${theme.fg("success", "YouTube transcript:")} ${theme.fg("success", "yt-dlp captions used")}`;
			if (d.youtubeTranscriptStatus === "unavailable") text += `\n${theme.fg("warning", "YouTube transcript:")} ${theme.fg("muted", `yt-dlp unavailable/no captions${d.youtubeTranscriptError ? ` — ${oneLine(d.youtubeTranscriptError, 90)}` : ""}`)}`;
			if (d.answer) markdown("Answer:", String(d.answer));
			if (d.tldr) markdown("TL;DR:", String(d.tldr));
			if (!d.answer && !d.tldr) {
				const content = markdownContent(textOutput(result), d);
				if (content?.trim()) markdown("Result:", content);
				else text += renderToolOutputBlock(textOutput(result), expanded, theme);
			}
			if (d.files && Object.keys(d.files).length > 0) {
				text += `\n\n${theme.fg("success", "Artifacts:")}`;
				for (const [key, value] of Object.entries(d.files)) {
					if (value) text += `\n- ${key}: ${linkFile(theme.fg("dim", String(value)), String(value), context.cwd)}`;
				}
			}
			if (d.artifactDir) text += `\n- artifactDir: ${linkFile(theme.fg("dim", d.artifactDir), d.artifactDir, context.cwd)}`;
			rows.text(text);
			return rows.view;
		},
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (fetchLimiter.active >= fetchLimiter.maxConcurrency) {
				onUpdate?.({
					content: [{ type: "text", text: `Waiting for a fetch slot (${fetchLimiter.active} active, ${fetchLimiter.pending} queued)...` }],
				});
			}
			const release = await fetchLimiter.acquire(signal);
			try {
				// Jiti can return unfinished exports to concurrent importers. Share the pending import so all callers wait.
				const { fetchUrl } = await (fetchModulePromise ??= import("./fetch-url.ts"));
				signal?.throwIfAborted();
				const result = await fetchUrl(params.url, config, ctx, params.prompt, onUpdate, signal);
				return {
					content: [{ type: "text", text: result.text }],
					details: result.details,
				};
			} finally {
				release();
			}
		},
	});

	if (!firecrawlConfigured) return;

	pi.registerTool({
		name: "firecrawl_search",
		label: "Firecrawl Search",
		description: "Search the web with Firecrawl.",
		promptSnippet: "Search the web with Firecrawl when discovery/research is needed instead of one known URL.",
		promptGuidelines: [
			"Use firecrawl_search when the user has a research question and no exact URL.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
		}),
		renderCall(args, theme, context) {
			return renderLine(`${theme.fg("toolTitle", theme.bold("firecrawl_search"))} ${theme.fg("accent", oneLine(args.query, 110))}`, theme, context);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return renderLine(theme.fg("warning", "firecrawl_search running…"), theme, context);
			const errorResult = renderErrorResult(result, theme, context);
			if (errorResult) return errorResult;
			const d = result.details || {};
			let text = theme.fg("success", "✓");
			text += typeof d.count === "number" ? ` ${d.count} results` : " search complete";
			if (Array.isArray(d.topResults) && d.topResults.length > 0) {
				for (const item of d.topResults) {
					const title = oneLine(item.title || "Untitled", 92);
					const url = clickableUrl(item.url);
					text += `\n- ${theme.fg("accent", title)}${url ? `\n  ${theme.fg("dim", url)}\n` : ""}`;
				}
			}
			if (expanded && d.files?.json) text += `\nJSON: ${linkFile(theme.fg("dim", d.files.json), d.files.json, context.cwd)}`;
			return renderLine(text, theme, context);
		}, 
		async execute(_toolCallId, params, signal, onUpdate) {
			if (!config.firecrawlApiKey) throw new Error("Firecrawl is not configured. Set FIRECRAWL_API_KEY or add web-smart-fetch.json beside the agent directory.");
			const client = await getFirecrawlClient(config);
			if (!client) throw new Error("Firecrawl is not configured. Set FIRECRAWL_API_KEY or add web-smart-fetch.json beside the agent directory.");
			onUpdate?.({ content: [{ type: "text", text: "Searching with Firecrawl..." }] });
			const result: any = await searchWithFirecrawl(client, params.query, 10, signal);
			const dir = makeArtifactDir(config.fetchesDir, "search", params.query);
			const files = {
				json: saveJson(join(dir, "result.json"), result),
			};
			const entries = getSearchEntries(result);
			const rows = entries
				.slice(0, 8)
				.map((r: any, i: number) => `#${i + 1} ${entryTitle(r)}\n${r.url || r.metadata?.sourceURL || ""}\n${preview(r.markdown || r.description || "", 1200)}`)
				.join("\n\n");
			return {
				content: [{ type: "text", text: `Firecrawl search results for: ${params.query}\n\n${rows}\n\nSaved full JSON: ${files.json}` }],
				details: {
					files,
					query: params.query,
					count: entries.length,
					topResults: entries.slice(0, 10).map((r: any) => ({
						title: entryTitle(r),
						url: r.url || r.metadata?.sourceURL || "",
					})),
				}, 
			};
		},
	});

	pi.registerTool({
		name: "firecrawl_crawl",
		label: "Firecrawl Crawl",
		description: "Crawl a site or section with Firecrawl.",
		promptSnippet: "Crawl a site or docs section with Firecrawl when multiple related pages need to be gathered.",
		promptGuidelines: [
			"Use firecrawl_crawl when the user wants a docs section or website area explored across multiple pages.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "Root URL to crawl" }),
		}),
		renderCall(args, theme, context) {
			return renderLine(`${theme.fg("toolTitle", theme.bold("firecrawl_crawl"))} ${theme.fg("accent", oneLine(args.url, 110))}`, theme, context);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return renderLine(theme.fg("warning", "firecrawl_crawl running…"), theme, context);
			const errorResult = renderErrorResult(result, theme, context);
			if (errorResult) return errorResult;
			const d = result.details || {};
			let text = `${theme.fg("success", "✓")} ${theme.fg("toolTitle", "firecrawl_crawl")} ${theme.fg("accent", oneLine(context.args?.url, 100))}`;
			if (typeof d.pages === "number") text += ` · ${d.pages} pages`;
			if (expanded) {
				if (d.mergedPath) text += `\nMerged: ${linkFile(theme.fg("dim", d.mergedPath), d.mergedPath, context.cwd)}`;
				if (d.jsonPath) text += `\nJSON: ${linkFile(theme.fg("dim", d.jsonPath), d.jsonPath, context.cwd)}`;
			}
			return renderLine(text, theme, context);
		},
		async execute(_toolCallId, params, signal, onUpdate) {
			if (!config.firecrawlApiKey) throw new Error("Firecrawl is not configured. Set FIRECRAWL_API_KEY or add web-smart-fetch.json beside the agent directory.");
			const client = await getFirecrawlClient(config);
			if (!client) throw new Error("Firecrawl is not configured. Set FIRECRAWL_API_KEY or add web-smart-fetch.json beside the agent directory.");
			onUpdate?.({ content: [{ type: "text", text: "Crawling with Firecrawl..." }] });
			const result: any = await crawlWithFirecrawl(client, params.url, 20, signal);
			const dir = makeArtifactDir(config.crawlDir, "crawl", params.url);
			const jsonPath = saveJson(join(dir, "result.json"), result);
			const docs = result?.data || [];
			const merged = docs
				.slice(0, 10)
				.map((d: any) => `## ${d.metadata?.title || d.metadata?.sourceURL || d.url || "Document"}\n${d.metadata?.sourceURL || d.url || ""}\n\n${truncate(d.markdown || "", 4000)}`)
				.join("\n\n");
			const mergedPath = saveText(join(dir, "merged.md"), merged);
			return {
				content: [{ type: "text", text: `Firecrawl crawl for: ${params.url}\n\nPages captured: ${docs.length}\n\n${merged}\n\nSaved full JSON: ${jsonPath}\nMerged markdown: ${mergedPath}` }],
				details: { jsonPath, mergedPath, pages: docs.length },
			};
		},
	});
}
