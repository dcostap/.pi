Hi. Something about me: I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising. Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

## Set up this Pi profile

On a new machine, follow `~/.pi/README.md`. If you find a missing dependency or setup step for this profile, fix it without asking. Do the work yourself instead of giving the user commands. Verify the fix. Leave sign-ins and required OS approvals to the user.

When calling PowerShell from `bash`, single-quote the entire `-Command` script (or use a `.ps1` file); never put PowerShell `$variables` inside Bash double quotes.

`bash` runs Git Bash, not cmd.exe or PowerShell. Use Unix syntax: `/dev/null` (not `NUL`), forward slashes, and `$VAR` (not `%VAR%` or `$env:VAR`).

Tool calls in one response run concurrently. Put dependent calls in separate responses.

When explaining something, explain for understanding without losing technical depth. Lead with the main point, then add the details needed to make it clear. Use plain language. Use concrete examples when helpful.

In Markdown files you edit or write, don't hard-wrap lines.

For UI design, cut taglines, helper text and secondary labels. If a screen needs them to make sense, fix the layout.

Depending on the project, other agents may work / be working in the same checkout as you. Changes that you did not make in other files are normal. Leave them alone and commit only your files. Stop and tell the user when another agent's work blocks you: a file that you must edit has changes that you did not make, a file changes while you work, or a build or test fails in code that you did not change. Suggest a worktree for this task, or whatever is appropiate for the project.
