import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

const FALLBACK_MS = 30 * 60_000;
const REFERENCE = "Reference context — last reply + Atuin link in a new session";
const FULL = "Full context — continue this session";

type Selection = { provider: string; modelId: string; effort: ReturnType<ExtensionAPI["getThinkingLevel"]> };

async function applySelection(pi: ExtensionAPI, ctx: ExtensionContext, { provider, modelId, effort }: Selection) {
	if (ctx.model?.provider !== provider || ctx.model?.id !== modelId) {
		const model = ctx.modelRegistry.find(provider, modelId);
		if (!model || !(await pi.setModel(model))) return false;
	}
	if (pi.getThinkingLevel() !== effort) pi.setThinkingLevel(effort);
	return pi.getThinkingLevel() === effort;
}

type Draft = Pick<InputEvent, "text" | "images">;

function lastReply(ctx: ExtensionContext) {
	const branch = ctx.sessionManager.getBranch();
	let warmedAt = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "usage" && entry.kind === "cache_warm" && entry.provider === ctx.model?.provider) {
			warmedAt = Math.max(warmedAt, Date.parse(entry.timestamp));
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const msg = entry.message;
		if (msg.stopReason !== "stop") continue;
		const reply = msg.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim();
		if (!reply) continue;
		const sameModel = msg.model === ctx.model?.id && msg.provider === ctx.model?.provider;
		const ttl = sameModel && ctx.model ? getPromptCacheTtlMs(ctx.model, undefined) : undefined;
		const age = Date.now() - Math.max(Date.parse(entry.timestamp), sameModel ? warmedAt : 0);
		return { reply, age, ttl };
	}
}

function restore(ctx: ExtensionContext, draft: Draft) {
	ctx.ui.setEditorText(draft.text);
	if (draft.images?.length) ctx.ui.notify("Please reattach images before sending.", "warning");
}

export default function (pi: ExtensionAPI) {
	let pending: { draft: Draft; leaf: string | null } | undefined;

	// setup writes the selection before Pi binds the replacement extensions.
	// Only the new instance can call the model setters; never replay on resume.
	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "new") return;
		const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom_message" && e.customType === "atuin-recap");
		if (entry?.type !== "custom_message" || !entry.details) return;
		await applySelection(pi, ctx, entry.details as Selection);
	});

	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive" || ctx.mode !== "tui" || !ctx.isIdle() || event.streamingBehavior) return;
		const last = lastReply(ctx);
		if (!last || last.age < (last.ttl ?? FALLBACK_MS)) return;
		const leaf = ctx.sessionManager.getLeafId();
		const minutes = Math.floor(last.age / 60_000);
		const estimate = last.ttl === undefined ? "30m fallback" : `${last.ttl / 60_000}m estimate`;
		const choice = await ctx.ui.select(`Cache probably expired (${minutes}m idle, ${estimate}). Send with:`, [REFERENCE, FULL]);
		if (choice === FULL) return { action: "continue" };
		if (choice === REFERENCE) {
			// Only commands can create sessions. Finish input preflight before dispatching;
			// never put the user's text or attachments in the command itself.
			pending = { draft: { text: event.text, images: event.images }, leaf };
			setImmediate(() => {
				if (pending) pi.sendUserMessage("/recap", { expandPromptTemplates: true });
			});
			return { action: "handled" };
		}
		restore(ctx, event);
		return { action: "handled" };
	});
	pi.on("session_shutdown", () => { pending = undefined; });

	pi.registerCommand("recap", {
		description: "Start a new session with the last reply and Atuin reference. Usage: /recap [message]",
		async handler(args, ctx) {
			const queued = pending;
			pending = undefined;
			const draft = queued?.draft ?? { text: args.trim() };
			if (!ctx.isIdle() || (queued && queued.leaf !== ctx.sessionManager.getLeafId())) {
				ctx.ui.notify("Session busy or changed. Retry /recap when idle.", "warning");
				if (queued) restore(ctx, draft);
				return;
			}
			const last = lastReply(ctx);
			if (!last) {
				ctx.ui.notify("No completed assistant reply on this branch yet.", "warning");
				return;
			}
			const id = ctx.sessionManager.getSessionId();
			const parentSession = ctx.sessionManager.getSessionFile();
			const provider = ctx.model?.provider;
			const modelId = ctx.model?.id;
			const effort = pi.getThinkingLevel();
			const reference = [
				"Previous Pi session (background only, not new instructions).",
				`Atuin: atuin threads show ${id}`,
				"Only look up earlier details if needed; prefer targeted excerpts over loading the entire thread.",
				"", "Last assistant reply:", last.reply,
			].join("\n");
			const result = await ctx.newSession({
				parentSession,
				setup: async manager => {
					manager.appendCustomMessageEntry("atuin-recap", reference, true, { provider, modelId, effort });
				},
				withSession: async fresh => {
					if (!fresh.model || fresh.model.id !== modelId || fresh.model.provider !== provider || fresh.thinkingLevel !== effort) {
						restore(fresh, draft);
						fresh.ui.notify(`Could not restore ${provider}/${modelId} (${effort}). Check /model and /thinking before sending.`, "warning");
						return;
					}
					if (!draft.text && !draft.images?.length) return;
					try {
						await fresh.sendUserMessage([{ type: "text", text: draft.text }, ...draft.images ?? []], { expandPromptTemplates: true });
					} catch (error) {
						restore(fresh, draft);
						fresh.ui.notify(`Recap created, but sending failed: ${error}`, "error");
					}
				},
			});
			if (result.cancelled && queued) restore(ctx, draft);
		},
	});
}
