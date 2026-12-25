import { canEnablePlugin, pluginInfo, PLUGINS, type PluginInfo } from "../core/plugins.ts";
import { many, one, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { actorId, requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

/**
 * Plugins per workspace (#764F). Off by default; only an owner switches one on or off.
 * Every plugin checks `pluginEnabled` on the server before it does anything, so a
 * switched-off plugin stops working at once (its settings and data stay).
 */

export interface PluginState extends PluginInfo {
  enabled: boolean;
  enabledAt: Date | null;
}

export async function pluginEnabled(q: Queryable, workspaceId: string, pluginId: string): Promise<boolean> {
  return !!(await one(q, "SELECT 1 FROM workspace_plugins WHERE workspace_id = $1 AND plugin_id = $2", [workspaceId, pluginId]));
}

/** All known plugins with their state in this workspace. Every member may read it. */
export async function listPlugins(ctx: AppContext, actor: Actor): Promise<PluginState[]> {
  const rows = await many<{ plugin_id: string; enabled_at: Date }>(ctx.db, "SELECT plugin_id, enabled_at FROM workspace_plugins WHERE workspace_id = $1", [actor.workspaceId]);
  const on = new Map(rows.map((r) => [r.plugin_id, r.enabled_at]));
  return PLUGINS.map((p) => ({ ...p, enabled: on.has(p.id), enabledAt: on.get(p.id) ?? null }));
}

export async function setPluginEnabled(ctx: AppContext, actor: Actor, pluginId: string, enabled: boolean): Promise<void> {
  requireRole(actor, ["owner"]);
  if (!pluginInfo(pluginId)) throw new ServiceError(404, "NOT_FOUND", "Dieses Plugin gibt es nicht.");
  if (enabled) {
    if (!canEnablePlugin(pluginId)) throw new ServiceError(409, "PLANNED", "Dieses Plugin ist geplant und lässt sich noch nicht einschalten.");
    await ctx.db.query("INSERT INTO workspace_plugins (workspace_id, plugin_id, enabled_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [actor.workspaceId, pluginId, actorId(actor)]);
  } else {
    await ctx.db.query("DELETE FROM workspace_plugins WHERE workspace_id = $1 AND plugin_id = $2", [actor.workspaceId, pluginId]);
  }
  await audit(ctx.db, actor, enabled ? "plugin.enabled" : "plugin.disabled", "workspace", actor.workspaceId, { plugin: pluginId });
}
