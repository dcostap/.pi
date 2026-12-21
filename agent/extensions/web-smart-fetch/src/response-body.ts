import { Buffer } from "node:buffer";

export class ResponseSizeLimitError extends Error {
	readonly limitBytes: number;
	readonly observedBytes?: number;

	constructor(label: string, limitBytes: number, observedBytes?: number) {
		const observed = typeof observedBytes === "number" ? ` (observed ${observedBytes} bytes)` : "";
		super(`${label} exceeds the ${limitBytes}-byte response limit${observed}`);
		this.name = "ResponseSizeLimitError";
		this.limitBytes = limitBytes;
		this.observedBytes = observedBytes;
	}
}

function declaredContentLength(response: Response): number | undefined {
	const raw = response.headers.get("content-length");
	if (!raw) return undefined;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export async function readResponseBuffer(
	response: Response,
	maxBytes: number,
	label = "Response body",
	signal?: AbortSignal,
): Promise<Buffer> {
	const limit = Math.max(1, Math.floor(maxBytes));
	const declared = declaredContentLength(response);
	if (declared !== undefined && declared > limit) {
		await response.body?.cancel().catch(() => undefined);
		throw new ResponseSizeLimitError(label, limit, declared);
	}

	if (!response.body) return Buffer.alloc(0);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		while (true) {
			if (signal?.aborted) {
				await reader.cancel(signal.reason).catch(() => undefined);
				throw signal.reason instanceof Error ? signal.reason : new Error("Operation aborted");
			}

			const { done, value } = await reader.read();
			if (done) break;
			if (!value?.byteLength) continue;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => undefined);
				throw new ResponseSizeLimitError(label, limit, total);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

/** Decode text with the BOM, the Content-Type charset or the HTML meta charset, in that order. */
export function decodeBody(body: Uint8Array, contentType: string): string {
	const head = Buffer.from(body.subarray(0, 1024)).toString("latin1");
	const declared = contentType.match(/charset\s*=\s*["']?([^\s"';]+)/i)?.[1];
	const meta = declared ? undefined : head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([^\s"'/>;]+)/i)?.[1];
	// ASCII bytes were readable enough to find the tag, so a UTF-16 meta charset is wrong.
	let label = declared ?? (meta && !/^utf-?16/i.test(meta) ? meta : "utf-8");
	if (head.startsWith("\xef\xbb\xbf")) label = "utf-8";
	else if (head.startsWith("\xff\xfe")) label = "utf-16le";
	else if (head.startsWith("\xfe\xff")) label = "utf-16be";
	try {
		return new TextDecoder(label).decode(body);
	} catch {
		return new TextDecoder().decode(body); // The page declares an unknown charset.
	}
}

export async function readResponseText(
	response: Response,
	maxBytes: number,
	label = "Response body",
	signal?: AbortSignal,
): Promise<string> {
	return decodeBody(await readResponseBuffer(response, maxBytes, label, signal), response.headers.get("content-type") ?? "");
}
