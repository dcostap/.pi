/**
 * Session Move Extension
 *
 * Move the current session into another cwd bucket and continue it there, in the same pi process
 *
 * Implementation strategy:
 *  1) Fork the current session file into the target cwd bucket using SessionManager.forkFrom(), keeping the session ID
 *  2) Clear the fork header's parentSession pointer
 *  3) Switch pi to the fork. Pi rebuilds tools, resources, and ctx.cwd for the target directory
 *  4) Trash the old session file
 *
 * The move_session tool schedules the command at agent_settled so Pi waits for the handoff
 * before accepting another prompt on the main input loop.
 *
 * Usage:
 *   /move-session <targetCwd>
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import {
    existsSync,
    statSync,
    openSync,
    readSync,
    writeSync,
    closeSync,
    renameSync,
    rmSync,
    unlinkSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";

import {
    getMainWorktreeRootFromWorktreeList,
    isMainWorktreeTarget,
    MAIN_WORKTREE_TOKEN,
    normalizeTargetCwd,
    withDiskCase,
} from "./_shared/normalize-target-cwd";

const TRASH_TIMEOUT_MS = 5000;
// Anvil's Pi extension shows Pi as working while an extension waits for work that starts the next turn.
const ANVIL_WAITING = "anvil:agent-waiting";
const HEADER_READ_MAX = 8192;
const COPY_CHUNK_SIZE = 65_536;

function getBranchSelectionWarning(
    sourceSessionFile: string,
    currentLeafId: string | null,
    commandName: string,
    actionName: string,
): string | null {
    try {
        const persistedSession = SessionManager.open(sourceSessionFile);
        const hasPersistedEntries = persistedSession.getEntries().length > 0;
        if (!hasPersistedEntries) {
            return null;
        }

        const persistedLeafId = persistedSession.getLeafId() as string | null;
        if (currentLeafId === null) {
            return `${commandName} will not preserve the current /tree root selection. It reopens at the session file's default branch tip. Consider /fork first or continue from the branch tip before ${actionName}.`;
        }

        if (currentLeafId !== persistedLeafId) {
            return `${commandName} will not preserve the current /tree selection. It reopens at the session file's default branch tip. Consider /fork first or continue from the branch tip before ${actionName}.`;
        }
    } catch {
        // Ignore warning-detection failures
    }

    return null;
}

/**
 * Remove parentSession from the first JSONL header line without loading
 * the entire file into memory
 */
function clearParentSession(sessionFile: string): void {
    const fd = openSync(sessionFile, "r");
    const headerBuffer = Buffer.alloc(HEADER_READ_MAX);
    const bytesRead = readSync(fd, headerBuffer, 0, HEADER_READ_MAX, 0);
    const headerChunk = headerBuffer.toString("utf-8", 0, bytesRead);
    const newlineIndex = headerChunk.indexOf("\n");

    if (newlineIndex === -1) {
        closeSync(fd);
        return;
    }

    const header = JSON.parse(headerChunk.slice(0, newlineIndex));
    if (!header.parentSession) {
        closeSync(fd);
        return;
    }

    delete header.parentSession;
    const newHeaderLine = JSON.stringify(header) + "\n";
    const originalHeaderBytes = Buffer.byteLength(headerChunk.slice(0, newlineIndex + 1), "utf-8");

    const temporaryPath = sessionFile + ".move-session-tmp";
    let writeFd: number | undefined;
    try {
        writeFd = openSync(temporaryPath, "w");
        const newHeaderBuffer = Buffer.from(newHeaderLine, "utf-8");
        writeSync(writeFd, newHeaderBuffer, 0, newHeaderBuffer.length);

        const copyBuffer = Buffer.alloc(COPY_CHUNK_SIZE);
        let position = originalHeaderBytes;
        for (;;) {
            const readCount = readSync(fd, copyBuffer, 0, COPY_CHUNK_SIZE, position);
            if (readCount === 0) break;
            writeSync(writeFd, copyBuffer, 0, readCount);
            position += readCount;
        }

        closeSync(writeFd);
        writeFd = undefined;
        closeSync(fd);
        renameSync(temporaryPath, sessionFile);
    } catch (error) {
        if (writeFd !== undefined) {
            try {
                closeSync(writeFd);
            } catch {
                // ignore cleanup close errors
            }
        }

        closeSync(fd);
        try {
            unlinkSync(temporaryPath);
        } catch {
            // ignore cleanup unlink errors
        }
        throw error;
    }
}

// Recycle-bin commands, tried in order. Each reads the file path from PI_TRASH_PATH or its last argument.
function trashCommands(filePath: string): Array<[string, string[]]> {
    const commands: Array<[string, string[]]> = [["trash", [filePath]]];
    if (process.platform === "win32") {
        commands.push(["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:PI_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')"]]);
    } else if (process.platform === "darwin") {
        commands.push(["osascript", ["-e", "on run argv", "-e", "tell application \"Finder\" to delete (POSIX file (item 1 of argv))", "-e", "end run", filePath]]);
    } else {
        commands.push(["gio", ["trash", filePath]], ["trash-put", [filePath]]);
    }
    return commands;
}

// Never permanently delete session files. If no recycle-bin command works, keep the old file.
export async function trashFileBestEffort(filePath: string): Promise<boolean> {
    const env = { ...process.env, PI_TRASH_PATH: filePath };
    for (const [command, args] of trashCommands(filePath)) {
        const ok = await new Promise<boolean>((resolve) => {
            execFile(command, args, { env, timeout: TRASH_TIMEOUT_MS, windowsHide: true }, (error) => resolve(!error));
        });
        if (ok) return true;
    }
    return false;
}

// OSC 7 tells the terminal its current directory. The shell under pi stays in its old directory, so without this
// the terminal's "current path" actions keep the old directory.
function reportTerminalDirectory(directory: string): void {
    if (!process.stdout?.isTTY) return;
    try {
        process.stdout.write(`\x1b]7;${pathToFileURL(directory).href}\x07`);
    } catch {
        // The terminal keeps its old directory
    }
}

export default function (pi: ExtensionAPI) {
    // From a move_session call until Pi settles, no other tool may run. Pi can run queued messages in the old
    // directory first, while the agent already believes that it is in the new one.
    let blockOtherTools = false;
    let pendingMove: { targetCwd: string; signal?: AbortSignal } | undefined;
    let sessionClosed = false;
    const clearMoveWait = () => {
        if (!pendingMove) return;
        pendingMove = undefined;
        pi.events.emit(ANVIL_WAITING, { source: "move-session", waiting: null });
    };
    pi.on("session_shutdown", () => {
        clearMoveWait(); // Release the wait while the old session can still send events.
        sessionClosed = true;
    });

    pi.on("tool_call", async (event) => {
        if (blockOtherTools) {
            return { block: true, reason: "A session move is pending. End your turn now. You continue in the target directory.", terminate: true };
        }
        if (event.toolName === "move_session") blockOtherTools = true;
    });
    pi.on("tool_execution_end", async (event) => {
        // A rejected move_session call, or one that another extension blocked, starts no move.
        if (event.toolName === "move_session" && !pendingMove) blockOtherTools = false;
    });
    pi.on("agent_settled", ({ aborted }, ctx) => {
        blockOtherTools = false;
        if (!pendingMove) return;
        if (aborted || pendingMove.signal?.aborted) {
            clearMoveWait();
            ctx.ui.notify("Session move cancelled because the agent turn was aborted", "warning");
            return;
        }
        // Pi awaits commands sent from agent_settled as part of the original prompt.
        // Dispatching from execute() instead lets the TUI submit input to a disposed session.
        pi.sendUserMessage(`/move-session ${pendingMove.targetCwd}`, { expandPromptTemplates: true });
    });

    const getMainWorktree = async (cwd: string): Promise<string> => {
        if (!existsSync(cwd)) throw new Error(`The current directory no longer exists: ${cwd}. Use an absolute target path.`);
        const result = await pi.exec("git", ["worktree", "list", "--porcelain"], { cwd, timeout: 15_000 });
        if (result.code !== 0) {
            throw new Error(result.stderr.trim() || `git worktree list --porcelain failed with code ${result.code}`);
        }
        return getMainWorktreeRootFromWorktreeList(result.stdout);
    };

    // Check everything that can fail before Pi closes the current session. Pi exits when a switch fails after that.
    const checkMove = async (rawTargetCwd: string, ctx: ExtensionContext): Promise<{ targetCwd: string; sourceSessionFile: string }> => {
        let targetCwd = isMainWorktreeTarget(rawTargetCwd)
            ? await getMainWorktree(ctx.cwd)
            : normalizeTargetCwd(rawTargetCwd, process.env, ctx.cwd);
        let isDirectory;
        try {
            isDirectory = statSync(targetCwd).isDirectory();
        } catch (error: any) {
            throw new Error(error?.code === "ENOENT" ? `Path does not exist: ${targetCwd}` : `Cannot access path: ${targetCwd}`);
        }
        if (!isDirectory) throw new Error(`Not a directory: ${targetCwd}`);
        targetCwd = withDiskCase(targetCwd);
        if (targetCwd === withDiskCase(ctx.cwd)) throw new Error(`The session is already in ${targetCwd}`);
        const sourceSessionFile = ctx.sessionManager.getSessionFile();
        if (!sourceSessionFile) throw new Error("No persistent session file (maybe started with --no-session)");
        return { targetCwd, sourceSessionFile };
    };

    // The parent of a managed subagent ends it when it settles, and keeps its session file path.
    // A move would lose the subagent's work. The parent selects its directory with cwd.
    if (!process.env.PI_SUBAGENT_CURRENT_AGENT_ID) pi.registerTool({
        name: "move_session",
        label: "Move session",
        description:
            "Move this session to another existing directory, for example a git worktree, and continue there. " +
            "The conversation moves with the session. Pi reloads tools, context files, and project configuration from the target. " +
            "Background processes, subagents, and SSH connections of this session stop.",
        promptSnippet: "Move this session to another directory, such as a git worktree",
        promptGuidelines: [
            "When you choose another directory as your task workspace, call move_session before editing or testing there.",
            "After creating a task worktree, your next tool call must be move_session with that worktree's path.",
            "Do not substitute shell cd, absolute paths, or tool working-directory options for moving the session.",
            "Call move_session alone. Pi continues the task automatically after the move; no user reply is needed.",
            "You may read reference files or use existing build tools outside the task workspace without moving.",
        ],
        parameters: Type.Object({
            path: Type.String({
                description: `Target directory: absolute, relative to the current directory, ~, or ${MAIN_WORKTREE_TOKEN}`,
            }),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const { targetCwd } = await checkMove(params.path, ctx);
            pendingMove = { targetCwd, signal };
            // Anvil shows Pi as working from the end of this turn until the turn in the target starts.
            pi.events.emit(ANVIL_WAITING, { source: "move-session", waiting: "the session move" });
            return {
                content: [{ type: "text", text: `The session moves to ${targetCwd} when this turn ends. End your turn now. Pi then continues the task there.` }],
                details: { targetCwd },
                terminate: true,
            };
        },
    });

    pi.registerCommand("move-session", {
        description: "Move session to another directory and continue there",
        getArgumentCompletions: (argumentPrefix: string) => {
            const trimmedPrefix = argumentPrefix.trimStart();
            if (!MAIN_WORKTREE_TOKEN.startsWith(trimmedPrefix)) {
                return null;
            }

            return [{
                value: MAIN_WORKTREE_TOKEN,
                label: MAIN_WORKTREE_TOKEN,
                description: "Move session to this repository's main git worktree",
            }];
        },
        handler: async (args, ctx) => {
            const continueAgent = pendingMove?.targetCwd === args.trim();
            try {
                await moveSession(args.trim(), ctx, continueAgent);
            } catch (error: any) {
                if (sessionClosed) throw error; // ctx and pi belong to the closed session.
                const reason = error?.message ?? String(error);
                ctx.ui.notify(`Session not moved: ${reason}`, "error");
                clearMoveWait();
                // The agent ended its turn for this move. Without a message it would stop in the middle of its task.
                if (continueAgent) pi.sendMessage({
                    customType: "move-session",
                    content: `The session did not move: ${reason}\nYour working directory is still ${ctx.cwd}. Correct the problem and call move_session again, or tell the user what blocks you.`,
                    display: true,
                }, { triggerTurn: true });
            } finally {
                clearMoveWait();
            }
        },
    });

    const moveSession = async (rawTargetCwd: string, ctx: ExtensionCommandContext, continueAgent: boolean) => {
        await ctx.waitForIdle();
        if (!rawTargetCwd) throw new Error("Usage: /move-session <targetCwd>");
        const { targetCwd, sourceSessionFile } = await checkMove(rawTargetCwd, ctx);

        const branchSelectionWarning = getBranchSelectionWarning(
            sourceSessionFile,
            ctx.sessionManager.getLeafId() as string | null,
            "/move-session",
            "moving",
        );
        if (branchSelectionWarning) {
            ctx.ui.notify(branchSelectionWarning, "warning");
        }

        // Keep the session ID: providers key their prompt cache on it. IDs are unique per directory.
        const sessionId = ctx.sessionManager.getSessionId();
        const id = SessionManager.findById(targetCwd, sessionId) ? undefined : sessionId;
        const destSessionFile = SessionManager.forkFrom(sourceSessionFile, targetCwd, undefined, { id }).getSessionFile();
        if (!destSessionFile) throw new Error("forkFrom() produced no session file");

        // We intend to move/replace the original session, so avoid leaving
        // a parentSession pointer that may dangle after trashing the source.
        try {
            clearParentSession(destSessionFile);
        } catch (error: any) {
            ctx.ui.notify(
                `Warning: could not clear parent session reference: ${error?.message ?? String(error)}`,
                "warning"
            );
        }

        // After a successful switch, ctx and pi belong to the old session. Do not use them.
        // Only this switch can transfer a reply channel. Never store it in a session file.
        const key = Symbol.for("pi.sessionMove");
        const host = process as NodeJS.Process & { [key]?: { source: string; destination: string; state: Map<string, string> } };
        const move = { source: sourceSessionFile, destination: destSessionFile, state: new Map<string, string>() };
        host[key] = move;
        try {
            const { cancelled } = await ctx.switchSession(destSessionFile, {
                // Runs only after a successful switch, before the agent continues.
                withSession: async (next) => {
                    delete host[key];
                    void trashFileBestEffort(sourceSessionFile);
                    // Pi can offer another directory if the target disappears during the switch.
                    reportTerminalDirectory(next.cwd);
                    if (!continueAgent) return;
                    await next.sendMessage({
                        customType: "move-session",
                        content: `The session moved to ${next.cwd}. Your working directory is now ${next.cwd}. Continue the task there.`,
                        display: true,
                    }, { triggerTurn: true });
                },
            });
            if (cancelled) {
                // The session continues in its old file. A leftover copy would cost a later move the session ID.
                rmSync(destSessionFile, { force: true });
                throw new Error("the switch was cancelled");
            }
        } finally {
            if (host[key] === move) delete host[key];
        }
    };
}
