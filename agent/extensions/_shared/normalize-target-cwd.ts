import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

export const MAIN_WORKTREE_TOKEN = "$main-worktree";

export function isMainWorktreeTarget(rawTargetCwd: string): boolean {
    return rawTargetCwd === MAIN_WORKTREE_TOKEN;
}

export function getMainWorktreeRootFromWorktreeList(worktreeListOutput: string): string {
    const firstEntry = worktreeListOutput.trim().split(/\n\n+/)[0];
    if (!firstEntry) {
        throw new Error("Cannot determine main git worktree from empty worktree list");
    }

    const lines = firstEntry.split("\n");
    if (lines.includes("bare")) {
        throw new Error("Cannot determine main git worktree from bare repository");
    }

    const worktreeLine = lines.find((line) => line.startsWith("worktree "));
    if (!worktreeLine) {
        throw new Error("Cannot determine main git worktree from worktree list");
    }

    return resolve(worktreeLine.slice("worktree ".length));
}

export function normalizeTargetCwd(
    rawTargetCwd: string,
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): string {
    let targetCwd = rawTargetCwd.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (process.platform === "win32") {
        // Agents copy these paths from Git Bash: /c/dev/x and /tmp/x.
        targetCwd = targetCwd.replace(/^\/([a-z])(?=\/|$)/i, "$1:/").replace(/^\/tmp(?=\/|$)/, () => tmpdir());
    }
    if (/^~(?=$|[\\/])/.test(targetCwd)) {
        const home = env.HOME || env.USERPROFILE;
        if (!home) {
            throw new Error("Cannot expand '~': $HOME is not set");
        }
        targetCwd = home + targetCwd.slice(1);
    }
    return resolve(cwd, targetCwd);
}

/** Use the letter case on disk. Pi would otherwise store sessions of one Windows directory in two places. Links stay unresolved. */
export function withDiskCase(directory: string): string {
    try {
        const real = realpathSync.native(directory);
        return real.toLowerCase() === directory.toLowerCase() ? real : directory;
    } catch {
        return directory;
    }
}
