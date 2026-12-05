import { renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export function writeAtomic(path: string, text: string): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}
