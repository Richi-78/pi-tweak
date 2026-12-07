/**
 * Plan Mode Extension
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, built-in write tools are disabled.
 *
 * Features:
 * - /plan command or Ctrl+Alt+P to toggle
 * - Bash restricted to allowlisted read-only commands
 * - Extracts numbered plan steps from "Plan:" sections
 * - [DONE:n] markers to complete steps during execution
 * - Progress tracking widget during execution
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import {
	allStepsComplete,
	extractPlanSection,
	extractTodoItems,
	isSafeCommand,
	markCompletedSteps,
	parsePlanMd,
	type TodoItem,
} from "./utils.ts";

// Tools
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "questionnaire"];
const NORMAL_MODE_TOOLS = ["read", "bash", "edit", "write"];
const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write"]);
const PLAN_MANAGED_TOOLS = new Set<string>([...PLAN_MODE_TOOLS, ...NORMAL_MODE_TOOLS]);

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	toolsBeforePlanMode?: string[];
	lastPlanSectionText?: string;
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

// Extract text content from an assistant message.
// Includes thinking blocks: with reasoning-max models the [DONE:n] tags and
// plan drafts usually land in thinking, not the visible text.
function getTextContent(message: AssistantMessage): string {
	return message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return (block as { thinking?: string }).thinking ?? "";
			return "";
		})
		.join("\n");
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let toolsBeforePlanMode: string[] | undefined;
	let lastPlanSectionText = "";

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("accent", `📋 ${completed}/${todoItems.length}`));
		} else if (planModeEnabled) {
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
		} else {
			ctx.ui.setStatus("plan-mode", undefined);
		}

		// Widget showing todo list
		if (executionMode && todoItems.length > 0) {
			const lines = todoItems.map((item) => {
				const text = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
				if (item.completed) {
					return ctx.ui.theme.fg("success", "☑ ") + ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(text));
				}
				return `${ctx.ui.theme.fg("muted", "☐ ")}${text}`;
			});
			ctx.ui.setWidget("plan-todos", lines);
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function uniqueToolNames(toolNames: string[]): string[] {
		return [...new Set(toolNames)];
	}

	function getPlanModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...activeToolNames.filter((name) => !PLAN_MODE_DISABLED_TOOLS.has(name)),
			...PLAN_MODE_TOOLS,
		]);
	}

	function getNormalModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...NORMAL_MODE_TOOLS,
			...activeToolNames.filter((name) => !PLAN_MANAGED_TOOLS.has(name)),
		]);
	}

	function enablePlanModeTools(): void {
		if (toolsBeforePlanMode === undefined) {
			toolsBeforePlanMode = pi.getActiveTools();
		}
		pi.setActiveTools(getPlanModeTools(toolsBeforePlanMode));
	}

	function restoreNormalModeTools(): void {
		pi.setActiveTools(toolsBeforePlanMode ?? getNormalModeTools(pi.getActiveTools()));
		toolsBeforePlanMode = undefined;
	}

	function persistState(): void {
		pi.appendEntry("plan-mode", {
			enabled: planModeEnabled,
			todos: todoItems,
			executing: executionMode,
			toolsBeforePlanMode,
			lastPlanSectionText,
		});
	}

	function togglePlanMode(ctx: ExtensionContext): void {
		planModeEnabled = !planModeEnabled;
		executionMode = false;
		todoItems = [];

		if (planModeEnabled) {
			enablePlanModeTools();
			ctx.ui.notify("Plan mode enabled. Built-in write tools disabled.");
		} else {
			restoreNormalModeTools();
			ctx.ui.notify("Plan mode disabled. Full access restored.");
		}
		updateStatus(ctx);
		persistState();
	}

	pi.registerCommand("plan", {
		description: "Toggle plan mode (read-only exploration)",
		handler: async (_args, ctx) => togglePlanMode(ctx),
	});

	pi.registerCommand("todos", {
		description: "Show current plan todo list",
		handler: async (_args, ctx) => {
			if (todoItems.length === 0) {
				ctx.ui.notify("No todos. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems.map((item, i) => `${i + 1}. ${item.completed ? "✓" : "○"} ${item.text}`).join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Block destructive bash commands in plan mode
	pi.on("tool_call", async (event) => {
		if (!planModeEnabled || event.toolName !== "bash") return;

		const command = event.input.command as string;
		if (!isSafeCommand(command)) {
			return {
				block: true,
				reason: `Plan mode: command blocked (not allowlisted). Use /plan to disable plan mode first.\nCommand: ${command}`,
			};
		}
	});

	// Filter out stale plan mode context when not in plan mode
	pi.on("context", async (event) => {
		if (planModeEnabled) return;

		return {
			messages: event.messages.filter((m) => {
				const msg = m as AgentMessage & { customType?: string };
				if (msg.customType === "plan-mode-context") return false;
				if (msg.role !== "user") return true;

				const content = msg.content;
				if (typeof content === "string") {
					return !content.includes("[PLAN MODE ACTIVE]");
				}
				if (Array.isArray(content)) {
					return !content.some(
						(c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"),
					);
				}
				return true;
			}),
		};
	});

	// Inject plan/execution context before a user prompt. Runs started by custom messages, such as
	// background task notifications, skip it: the context from the last prompt is still in the
	// conversation, and adding it again on every notification would only repeat it.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;

		if (planModeEnabled) {
			return {
				message: {
					customType: "plan-mode-context",
					content: `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis.

Restrictions:
- Built-in edit and write tools are disabled
- Other currently active tools remain available
- Bash is restricted to an allowlist of read-only commands

Ask clarifying questions using the questionnaire tool.
Use brave-search skill via bash for web research.

Create a detailed numbered plan under a "Plan:" header:

Plan:
1. First step description
2. Second step description
...

Do NOT attempt to make changes - just describe what you would do.`,
					display: false,
				},
			};
		}

		if (executionMode && todoItems.length > 0) {
			const remaining = todoItems.filter((t) => !t.completed);
			const todoList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTING PLAN - Full tool access enabled]

Remaining steps:
${todoList}

Execute each step in order.
After completing a step, include a [DONE:n] tag in your response.`,
					display: false,
				},
			};
		}
	});

	// Track progress after each turn
	pi.on("turn_end", async (event, ctx) => {
		if (!executionMode || todoItems.length === 0) return;
		if (!isAssistantMessage(event.message)) return;

		const newlyDone = markCompletedSteps(getTextContent(event.message), todoItems);
		// Always refresh: cheap, keeps the widget consistent even when nothing matched.
		updateStatus(ctx);
		persistState();

		// Keep plan.md in sync when steps complete (only on NEW completions,
		// so repeated [DONE:n] tags don't trigger redundant rewrite turns).
		if (newlyDone > 0 && lastPlanSectionText) {
			const progressLines = todoItems.map((t) => `- [${t.completed ? "x" : " "}] ${t.step}. ${t.text}`).join("\n");
			const planMdContent = `# Plan\n\n${lastPlanSectionText}\n\n## Progress\n\n${progressLines}`;
			pi.sendMessage(
				{
					customType: "update-plan-md",
					content: `Update plan.md in the current working directory with the following EXACT content:\n\n\`\`\`\n${planMdContent}\n\`\`\``,
					display: false,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}
	});

	// ── plan.md persistence helpers ──────────────────────────────────────

	/**
	 * Send a silent message to the agent asking it to check for and read plan.md.
	 */
	function checkForExistingPlanMd(ctx: ExtensionContext): void {
		pi.sendMessage(
			{
				customType: "check-plan-md",
				content:
					"Check if plan.md exists in the current working directory. If it exists, read it and report its full contents verbatim. If it doesn't exist, reply with exactly: NO_PLAN_MD_FOUND",
				display: false,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}

	/**
	 * Send a message to the agent instructing it to write plan.md.
	 */
	function sendPlanMdWriteInstruction(): void {
		const progressLines = todoItems.map((t) => `- [${t.completed ? "x" : " "}] ${t.step}. ${t.text}`).join("\n");
		const planMdContent = `# Plan\n\n${lastPlanSectionText}\n\n## Progress\n\n${progressLines}`;

		pi.sendMessage(
			{
				customType: "write-plan-md",
				content: `IMPORTANT: Before executing any steps, save this plan to plan.md in the current working directory.\n\nWrite the following EXACT content to plan.md:\n\n\`\`\`\n${planMdContent}\n\`\`\``,
				display: false,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}

	/**
	 * Handle the agent's response to the plan.md check: offer to continue,
	 * replace, or delete the existing plan.
	 */
	async function handleExistingPlanMd(content: string, ctx: ExtensionContext): Promise<void> {
		if (content.includes("NO_PLAN_MD_FOUND")) return;

		const todos = parsePlanMd(content);
		if (todos.length === 0) return;

		const choice = await ctx.ui.select("Existing plan.md found. What would you like to do?", [
			"Continue this plan",
			"Create a new plan",
			"Delete old plan and start fresh",
		]);
		if (!choice) return;

		if (choice.startsWith("Continue")) {
			const remaining = todos.filter((t) => !t.completed);
			if (remaining.length === 0) {
				// Nothing left to do — clear plan state
				executionMode = false;
				todoItems = [];
				updateStatus(ctx);
				persistState();
				pi.sendMessage(
					{
						customType: "plan-complete",
						content: "**Plan Complete!** ✓\n\nAll steps in plan.md are already done.",
						display: true,
					},
					{ deliverAs: "nextTurn" },
				);
				return;
			}

			// Resume execution from the last uncompleted step
			planModeEnabled = false;
			executionMode = true;
			todoItems = todos;
			// Keep the plan text (everything before "## Progress") so progress
			// updates can rewrite plan.md without losing the plan section.
			const progressIdx = content.indexOf("## Progress");
			lastPlanSectionText = (progressIdx >= 0 ? content.slice(0, progressIdx) : content)
				.replace(/^# Plan\s*\n/i, "")
				.trim();
			restoreNormalModeTools();
			updateStatus(ctx);
			persistState();

			const remainingList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			pi.sendMessage(
				{
					customType: "plan-mode-execute",
					content: `Continue executing the existing plan from plan.md.\n\nRemaining steps:\n${remainingList}\n\nStart with the next uncompleted step. After completing a step, include a [DONE:n] tag.`,
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice.startsWith("Create")) {
			pi.sendMessage(
				{
					customType: "plan-mode-new",
					content: "Create a new plan. You may refer to the existing plan.md for context but start fresh.",
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice.startsWith("Delete")) {
			pi.sendMessage(
				{
					customType: "plan-mode-delete",
					content: "Delete plan.md from the current working directory and start fresh — create a new plan.",
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}
	}

	// Handle plan completion and plan mode UI
	pi.on("agent_end", async (event, ctx) => {
		// Intercept plan.md check / write / action responses before the main logic
		const lastUserMsg = [...event.messages].reverse().find((m) => m.role === "user");
		const lastUserCustomType = lastUserMsg
			? (lastUserMsg as AgentMessage & { customType?: string }).customType
			: undefined;
		if (lastUserCustomType === "check-plan-md") {
			const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
			if (lastAssistant) await handleExistingPlanMd(getTextContent(lastAssistant), ctx);
			return;
		}
		if (
			lastUserCustomType === "write-plan-md" ||
			lastUserCustomType === "plan-mode-delete" ||
			lastUserCustomType === "plan-mode-new"
		) {
			// Agent has written/deleted/created plan.md — nothing more to do
			return;
		}

		// Check if execution is complete
		if (executionMode && todoItems.length > 0) {
			// Fallback: the model wrapped up without [DONE:n] tags ("All steps complete").
			const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
			if (lastAssistant && allStepsComplete(getTextContent(lastAssistant))) {
				for (const t of todoItems) t.completed = true;
			}
			if (todoItems.every((t) => t.completed)) {
				const completedList = todoItems.map((t) => `~~${t.text}~~`).join("\n");
				pi.sendMessage(
					{ customType: "plan-complete", content: `**Plan Complete!** ✓\n\n${completedList}`, display: true },
					// nextTurn: delivered with the next user prompt instead of triggering an
					// extra (expensive, reasoning-max) LLM turn to acknowledge the card.
					{ deliverAs: "nextTurn" },
				);
				executionMode = false;
				todoItems = [];
				updateStatus(ctx);
				persistState(); // Save cleared state so resume doesn't restore old execution mode
			}
			return;
		}

		if (!planModeEnabled || !ctx.hasUI) return;

		// Extract todos from last assistant message
		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		if (lastAssistant) {
			const extracted = extractTodoItems(getTextContent(lastAssistant));
			if (extracted.length > 0) {
				todoItems = extracted;
				lastPlanSectionText = extractPlanSection(getTextContent(lastAssistant));
			}
		}

		if (todoItems.length === 0) return;
		persistState();

		// Show plan steps and prompt for next action
		const todoListText = todoItems.map((t, i) => `${i + 1}. ☐ ${t.text}`).join("\n");
		const planTodoListMessage = {
			customType: "plan-todo-list",
			content: `**Plan Steps (${todoItems.length}):**\n\n${todoListText}`,
			display: true,
		};

		const choice = await ctx.ui.select("Plan mode - what next?", [
			"Execute the plan (track progress)",
			"Stay in plan mode",
			"Refine the plan",
		]);

		if (choice?.startsWith("Execute")) {
			const firstTodoItem = todoItems[0];
			if (!firstTodoItem) return;

			planModeEnabled = false;
			executionMode = true;
			restoreNormalModeTools();
			updateStatus(ctx);
			persistState();

			// Write plan.md now that write tools are available
			if (lastPlanSectionText) {
				sendPlanMdWriteInstruction();
			}

			const remainingList = todoItems.map((t) => `${t.step}. ${t.text}`).join("\n");
			const execMessage = `Execute the plan.

Remaining steps:
${remainingList}

Start with: ${firstTodoItem.text}
After completing a step, include a [DONE:n] tag in your response.`;
			pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
			pi.sendMessage(
				{ customType: "plan-mode-execute", content: execMessage, display: true },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine the plan") {
			const refinement = await ctx.ui.editor("Refine the plan:", "");
			if (refinement?.trim()) {
				pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
				pi.sendUserMessage(refinement.trim(), { deliverAs: "followUp" });
			}
		}
	});

	// Restore state on session start/resume
	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("plan") === true) {
			planModeEnabled = true;
		}

		const entries = ctx.sessionManager.getEntries();

		// Restore persisted state
		const planModeEntry = entries
			.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "plan-mode")
			.pop() as { data?: PlanModeState } | undefined;

		if (planModeEntry?.data) {
			planModeEnabled = planModeEntry.data.enabled ?? planModeEnabled;
			todoItems = planModeEntry.data.todos ?? todoItems;
			executionMode = planModeEntry.data.executing ?? executionMode;
			toolsBeforePlanMode = planModeEntry.data.toolsBeforePlanMode ?? toolsBeforePlanMode;
			lastPlanSectionText = planModeEntry.data.lastPlanSectionText ?? lastPlanSectionText;
		}

		// On resume: re-scan messages to rebuild completion state
		// Only scan messages AFTER the last "plan-mode-execute" to avoid picking up [DONE:n] from previous plans
		const isResume = planModeEntry !== undefined;
		if (isResume && executionMode && todoItems.length > 0) {
			// Find the index of the last plan-mode-execute entry (marks when current execution started)
			let executeIndex = -1;
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i] as { type: string; customType?: string };
				if (entry.customType === "plan-mode-execute") {
					executeIndex = i;
					break;
				}
			}

			// Only scan messages after the execute marker
			const messages: AssistantMessage[] = [];
			for (let i = executeIndex + 1; i < entries.length; i++) {
				const entry = entries[i];
				if (entry.type === "message" && "message" in entry && isAssistantMessage(entry.message as AgentMessage)) {
					messages.push(entry.message as AssistantMessage);
				}
			}
			const allText = messages.map(getTextContent).join("\n");
			markCompletedSteps(allText, todoItems);
		}

		if (planModeEnabled) {
			enablePlanModeTools();
		}

		// Check for an existing plan.md when plan mode is active
		if (planModeEnabled) {
			checkForExistingPlanMd(ctx);
		}

		updateStatus(ctx);
	});
}
