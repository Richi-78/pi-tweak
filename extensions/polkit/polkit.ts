import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Route explicit sudo invocations in Pi's bash tool through pkexec.
 * Polkit's configured authentication agent handles the password prompt;
 * this extension never collects or stores credentials.
 */
export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return;

    const input = event.input as { command?: string };
    if (typeof input.command !== "string") return;

    // Define sudo as a shell function for this one bash invocation. This avoids
    // brittle parsing/rewriting of shell syntax and delegates authorization to
    // the system's polkit agent via pkexec.
    input.command = `sudo() { command pkexec "$@"; }\n${input.command}`;
  });

  pi.on("before_agent_start", async (event) => ({
    systemPrompt:
      `${event.systemPrompt}\n\n` +
      "Privilege escalation: For commands that require root, invoke them explicitly with `pkexec COMMAND` (or `sudo COMMAND`, which this session routes through pkexec). Polkit's system authentication agent handles authorization. Do not request, read, or pass passwords on the command line. Do not run unrelated commands as root. If no polkit authentication agent is available or authorization is denied, report that rather than bypassing the policy.",
  }));
}
