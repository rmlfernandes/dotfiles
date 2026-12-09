// Minimal footer: "folder (branch)" on the left, "model • thinking • context %" on the right
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

      return {
        dispose: unsubscribe,
        invalidate() {},
        render(width: number): string[] {
          const branch = footerData.getGitBranch();
          const left = theme.fg("dim", basename(ctx.cwd) + (branch ? ` (${branch})` : ""));

          const parts = [ctx.model?.name ?? ctx.model?.id ?? "no model"];
          if (ctx.model?.reasoning) parts.push(pi.getThinkingLevel());

          // Context use turns yellow at 70% and red at 90%
          const percent = ctx.getContextUsage()?.percent;
          const color = percent == null || percent < 70 ? "dim" : percent < 90 ? "warning" : "error";
          const context = percent == null ? "?%" : `${Math.round(percent)}%`;
          const right = theme.fg("dim", `${parts.join(" • ")} • `) + theme.fg(color, context);

          const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
          return [truncateToWidth(left + pad + right, width)];
        },
      };
    });
  });
}
