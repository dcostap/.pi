Follow the [setup guide](README.md) on a new machine. Install and configure missing dependencies for this Pi profile without asking.

In extensions, use `ctx.cwd` for project paths and new local processes. Do not use `process.cwd()`. Pi does not change `process.cwd()` when a session switches to another project.
