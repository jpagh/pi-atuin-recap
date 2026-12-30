import { truncateToWidth } from "@earendil-works/pi-tui";
import { clampThinkingLevel, getPromptCacheTtlMs, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";

const FALLBACK_MS = 30 * 60_000;
const REFERENCE = "Reference context — last reply + Atuin link in a new session";
const FULL = "Full context — continue this session";

type Selection = { provider: string; modelId: string; effort: ReturnType<ExtensionAPI["getThinkingLevel"]> };

// Pi's built-in selector takes focus from the editor. Handle the same bindings
// here and stage changes until Enter, so Escape leaves the session untouched.
function chooseContext(pi: ExtensionAPI, ctx: ExtensionContext, title: string) {
	const available = ctx.modelRegistry.getAvailable();
	const models = ctx.scopedModels.length
		? ctx.scopedModels.filter(s => available.some(m => m.provider === s.model.provider && m.id === s.model.id))
		: available.map(model => ({ model, thinkingLevel: undefined }));
	const settings = pi.getSettings();
	let model = ctx.model;
	let effort = pi.getThinkingLevel();
	let full = false;
	return ctx.ui.custom<{ full: boolean; selection: Selection } | undefined>((tui, theme, keys, done) => ({
		invalidate() {},
		render(width) {
			return [
				theme.fg("accent", title),
				`  ${model?.provider}/${model?.id} · ${effort}`,
				(full ? "  " : "→ ") + REFERENCE,
				(full ? "→ " : "  ") + FULL,
				theme.fg("dim", "↑↓ context · Ctrl+P model · Shift+Tab effort · Enter send · Esc cancel"),
			].map(line => truncateToWidth(line, width));
		},
		handleInput(data) {
			const forward = keys.matches(data, "app.model.cycleForward");
			if (keys.matches(data, "tui.select.cancel")) return done(undefined);
			if (keys.matches(data, "tui.select.confirm")) {
				return done(model ? { full, selection: { provider: model.provider, modelId: model.id, effort } } : undefined);
			}
			if (forward || keys.matches(data, "app.model.cycleBackward")) {
				const i = models.findIndex(s => s.model.provider === model?.provider && s.model.id === model?.id);
				const n = models.length;
				if (!n || (n === 1 && i === 0)) return;
				const next = models[i < 0 ? (forward ? 0 : n - 1) : (i + (forward ? 1 : -1) + n) % n];
				model = next.model;
				const id = `${model.provider}/${model.id}`;
				effort = clampThinkingLevel(model, next.thinkingLevel ?? settings.modelThinkingLevels?.[id] ?? settings.defaultThinkingLevel ?? effort);
			} else if (model && keys.matches(data, "app.thinking.cycle")) {
				const levels = getSupportedThinkingLevels(model);
				effort = levels[(levels.indexOf(effort) + 1) % levels.length];
			} else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
				full = !full;
			}
			tui.requestRender();
		},
	}));
}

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
	let pending: { draft: Draft; leaf: string | null; selection?: Selection } | undefined;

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
		const choice = await chooseContext(pi, ctx, `Cache probably expired (${minutes}m idle, ${estimate}). Send with:`);
		if (choice?.full) {
			const applied = await applySelection(pi, ctx, choice.selection).catch(() => false);
			if (applied) return { action: "continue" };
			ctx.ui.notify("Could not apply the selected model and effort. Nothing sent.", "warning");
		} else if (choice) {
			const { selection } = choice;
			// Only commands can create sessions. Finish input preflight before dispatching;
			// never put the user's text or attachments in the command itself.
			pending = { draft: { text: event.text, images: event.images }, leaf, selection };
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
			const selection = queued?.selection;
			const provider = selection?.provider ?? ctx.model?.provider;
			const modelId = selection?.modelId ?? ctx.model?.id;
			const effort = selection?.effort ?? pi.getThinkingLevel();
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
