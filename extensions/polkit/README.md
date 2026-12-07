# Polkit Extension

Routes explicit `sudo` invocations in Pi's bash tool through `pkexec`, so privilege
escalation is authorized by the system's polkit authentication agent instead of a
password being handled by the agent.

## How It Works

- When the agent runs a bash command containing `sudo`, the extension prepends a
  shell function definition for that single invocation:

  ```sh
  sudo() { command pkexec "$@"; }
  ```

  This avoids brittle parsing/rewriting of shell syntax and delegates authorization
  to polkit via `pkexec`.
- A system prompt instruction tells the agent to use `pkexec`/`sudo` explicitly for
  root commands, never to request, read, or pass passwords on the command line, and
  to report authorization failures instead of bypassing the policy.

## Security Notes

- **No credentials are collected or stored** by the extension. The polkit agent
  handles the authentication prompt.
- The `sudo` shell function only applies to the individual bash invocation it is
  prepended to; it does not persist across commands.
- Authorization is still governed by your system's polkit policy. If no
  authentication agent is available or the user denies authorization, the command
  fails.
- This extension does not make the agent root by itself; it only routes explicit
  `sudo`/`pkexec` usage through polkit.

## Installation

Copy `polkit.ts` to your Pi extensions directory:

```
~/.pi/agent/extensions/polkit.ts
```

The extension is loaded automatically by the Pi coding agent. No additional
configuration needed.

## Requirements

- A system with polkit and a running authentication agent (e.g. `polkit-gnome`,
  `lxsession`, or your desktop environment's agent).
- `pkexec` available (usually part of `polkit` / `policykit-1`).