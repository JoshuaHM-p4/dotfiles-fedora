/**
 * /cp [notes] — commit and push on a cheaper model, then switch back.
 *
 * Switches the session to a cheaper model for one agent run (per RULES below),
 * sends the commit-and-push prompt, and restores the original model and thinking
 * level when the run ends. Only the live session changes; pi.setModel never writes
 * modelRoles, so config.yml and new sessions are untouched.
 *
 * A model with no matching rule (already cheap, or not listed) runs as is.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type Model = Parameters<ExtensionAPI["setModel"]>[0];
type Level = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

/** The slice of the extension context this file uses. */
type Ctx = {
  models: { current(): Model | undefined; resolve(spec: string): Model | undefined };
  ui: { notify(message: string, level: "info" | "warning" | "error"): void };
  isIdle(): boolean;
};

/** First match on the current model id wins. `to` is a `provider/id` selector. */
const RULES: { match: RegExp; to: string; thinking: Level }[] = [
  { match: /gpt-6\.1-sol/, to: "openai-codex/gpt-6.1-terra", thinking: "medium" },
  { match: /claude-(opus|fable)/, to: "anthropic/claude-sonnet-5-5", thinking: "medium" },
];

const PROMPT = [
  "Commit the current changes and push the current branch.",
  "1. Check git status and the diff first. Stage only files that belong to this work.",
  "2. Write a concise commit message in the style of recent commits (git log).",
  "3. Push to the branch's upstream (set it if missing). Never force-push, never change code.",
  "4. Finish with the commit hash, branch, and push result.",
].join("\n");

type Run = { original: Model; thinking: Level | undefined; cheap: Model };

const sel = (m: Model | undefined): string => (m ? `${m.provider}/${m.id}` : "none");
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export default function (pi: ExtensionAPI) {
  let run: Run | undefined;

  // Put the original model and thinking level back, unless the user already switched away.
  const restore = async (ctx: Ctx): Promise<void> => {
    const r = run;
    if (!r) return;
    run = undefined;
    if (sel(ctx.models.current()) !== sel(r.cheap)) return;
    try {
      if (!(await pi.setModel(r.original))) throw new Error("no API key");
      if (r.thinking !== undefined) pi.setThinkingLevel(r.thinking);
      ctx.ui.notify(`/cp: back on ${sel(r.original)}`, "info");
    } catch (e) {
      ctx.ui.notify(
        `/cp: could not restore ${sel(r.original)} (${reason(e)}). Still on ${sel(r.cheap)}; use /switch.`,
        "error",
      );
    }
  };

  pi.registerCommand("cp", {
    description: "Commit and push on a cheaper model, then switch back",
    handler: async (args, ctx) => {
      if (run) return ctx.ui.notify("/cp is already running", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("/cp: wait for the current turn to finish", "warning");

      const original = ctx.models.current();
      const rule = original && RULES.find((r) => r.match.test(original.id));
      const notes = args.trim();
      const prompt = notes ? `${PROMPT}\n\nExtra instructions: ${notes}` : PROMPT;

      if (original && rule) {
        const cheap = ctx.models.resolve(rule.to);
        if (!cheap) return ctx.ui.notify(`/cp: ${rule.to} is not available; not switching`, "error");
        const thinking = pi.getThinkingLevel();
        try {
          if (!(await pi.setModel(cheap))) throw new Error("no API key");
        } catch (e) {
          return ctx.ui.notify(`/cp: cannot switch to ${rule.to} (${reason(e)})`, "error");
        }
        pi.setThinkingLevel(rule.thinking);
        run = { original, thinking, cheap };
        ctx.ui.notify(`/cp: ${sel(original)} -> ${sel(cheap)} for this run`, "info");
      } else {
        ctx.ui.notify(`/cp: no cheaper model mapped for ${sel(original)}; running as is`, "info");
      }

      pi.sendUserMessage(prompt);
    },
  });

  pi.on("agent_end", async (_event, ctx) => restore(ctx));
  // Quitting mid-run would otherwise leave the cheap model as the session's resume model.
  pi.on("session_shutdown", async (_event, ctx) => restore(ctx));
}
