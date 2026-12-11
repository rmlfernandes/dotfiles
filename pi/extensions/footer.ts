// Minimal footer: "folder (branch)" on the left, "[radius usage •] model • thinking • context %" on the right.
// Radius plan usage appears only while the active model is a Radius model.
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const RADIUS_API = "https://radius.pi.dev/v1";

interface RadiusUsage {
  tier: string;
  used: number;
  allowance: number;
  resetsAt: string;
  overflow: boolean;
}

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const isRadius = (ctx: ExtensionContext) => ctx.model?.provider === "radius";

export default function (pi: ExtensionAPI) {
  let usage: RadiusUsage | undefined;
  let identity: { orgId: string; principalId: string } | undefined;
  let fetching = false;
  let requestRender = () => {};

  async function radiusGet(ctx: ExtensionContext, path: string): Promise<any> {
    const result = await ctx.modelRegistry.getProviderAuth("radius");
    const key = result?.auth.apiKey;
    if (!key) throw new Error("no radius credentials");
    const res = await fetch(`${RADIUS_API}${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`radius ${res.status}`);
    return res.json();
  }

  // Fetch plan usage; on any failure keep the segment hidden rather than break the footer
  async function refresh(ctx: ExtensionContext) {
    if (!isRadius(ctx) || fetching) return;
    fetching = true;
    try {
      if (!identity) {
        const c = await radiusGet(ctx, "/context");
        identity = { orgId: c.organization.id, principalId: c.actor.principal_id };
      }
      const m = await radiusGet(ctx, `/organizations/${identity.orgId}/billing/membership`);
      const seat = m.seats?.find((s: any) => s.principal_id === identity!.principalId);
      const tier = m.tiers?.find((t: any) => t.id === seat?.tier);
      usage =
        seat && m.membership
          ? {
              tier: tier?.label ?? seat.tier,
              used: seat.used ?? 0,
              allowance: seat.allowance ?? tier?.monthly_allowance ?? 0,
              resetsAt: m.membership.current_period_end,
              overflow: !!m.plan_overflow_enabled,
            }
          : undefined;
    } catch {
      usage = undefined;
    } finally {
      fetching = false;
      requestRender();
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
      requestRender = () => tui.requestRender();

      return {
        dispose: unsubscribe,
        invalidate() {},
        render(width: number): string[] {
          const branch = footerData.getGitBranch();
          const left = theme.fg("dim", basename(ctx.cwd) + (branch ? ` (${branch})` : ""));

          // Radius plan usage: yellow at 70%, red at 90%, "limit" once exhausted without overflow
          let radius = "";
          if (usage && isRadius(ctx)) {
            const pct = usage.allowance ? (usage.used / usage.allowance) * 100 : 0;
            const color = pct < 70 ? "dim" : pct < 90 ? "warning" : "error";
            const limit = pct >= 100 && !usage.overflow ? " limit" : "";
            radius = theme.fg(color, `${money(usage.used)}/${money(usage.allowance)}${limit}`) + theme.fg("dim", " • ");
          }

          const parts = [ctx.model?.name ?? ctx.model?.id ?? "no model"];
          if (ctx.model?.reasoning) parts.push(pi.getThinkingLevel());

          // Context use turns yellow at 70% and red at 90%
          const percent = ctx.getContextUsage()?.percent;
          const color = percent == null || percent < 70 ? "dim" : percent < 90 ? "warning" : "error";
          const context = percent == null ? "?%" : `${Math.round(percent)}%`;
          const right = radius + theme.fg("dim", `${parts.join(" • ")} • `) + theme.fg(color, context);

          const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
          return [truncateToWidth(left + pad + right, width)];
        },
      };
    });

    void refresh(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    if (!isRadius(ctx)) return requestRender();
    void refresh(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    await refresh(ctx);
  });
}
