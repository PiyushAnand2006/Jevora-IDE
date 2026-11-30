# Jevora IDE v0.5.8

- Auto switches to another configured model after an API error or rate limit. When another fallback remains, Auto gives the current model up to 45 seconds, including time in the provider queue.
- The agent keeps a working fallback for subsequent turns in the same agent call, with its conversation and tool results intact.
- Build agents get shell-specific guidance and begin new projects with source and configuration files before checking package registries.
- The agent timeline shows model waits, generation, command execution, and command timeouts.
