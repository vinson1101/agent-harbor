import { useEffect, useRef, useState } from "react";
import { MessagesSquare, RefreshCw, X } from "lucide-react";
import type { DshSessions } from "../../shared/dsh-sessions";
import { api } from "@/state/api";
import { useStore, type Bot } from "@/state/store";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { cn } from "@/lib/cn";

const sessionName = (session: DshSessions["sessions"][number]) => session.title || `${session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || "未命名会话"} · ${session.sessionId.slice(-8)}`;

export function DshSessionPicker({ bot }: { bot: Bot }) {
  const { state } = useStore();
  const enabled = state.instances.find(i => i.instanceId === bot.modelSelection?.instanceId)?.capabilities?.dshSessions === true;
  return enabled ? <OwnerPicker key={`${bot.id}:${bot.threadId}:${bot.modelSelection?.instanceId}`} bot={bot} /> : null;
}

function OwnerPicker({ bot }: { bot: Bot }) {
  const owner = useOwnerOrAdmin();
  return owner ? <Picker bot={bot} /> : null;
}

function Picker({ bot }: { bot: Bot }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<DshSessions | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const path = `/api/bots/${encodeURIComponent(bot.id)}/threads/${encodeURIComponent(bot.threadId)}/dsh-sessions`;
  const load = async (sessionId?: string | null) => {
    const request = ++generation.current;
    setLoading(true); setError("");
    try {
      const result = await api<DshSessions>(path, sessionId === undefined ? {} : { method: "PUT", body: JSON.stringify({ sessionId }) });
      if (request === generation.current) { setData(result); if (sessionId !== undefined) setOpen(false); }
    } catch (error) { if (request === generation.current) setError(error instanceof Error ? error.message : "DSH 会话加载失败。"); }
    finally { if (request === generation.current) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { generation.current++; }; }, [path]);
  const current = data?.sessions.find(s => s.sessionId === data.effectiveSessionId);
  const title = current?.title || (data?.effectiveSessionId === data?.defaultSessionId ? "AgentHarbor专用" : current ? sessionName(current) : "所选会话不可用");
  const rows = (data?.sessions ?? []).filter(s => `${s.title} ${s.cwd} ${s.sessionId}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => Number(b.deliverable) - Number(a.deliverable));
  const disabled = loading || Boolean(bot.busy) || Boolean(data?.pending);
  return <div className="relative min-w-0 max-w-64">
    <button type="button" aria-label="选择 DSH 会话" aria-expanded={open}
      onClick={() => { setOpen(!open); if (!open) void load(); }}
      className={cn("flex h-8 max-w-full items-center gap-1.5 rounded-full px-2.5 text-[12px] text-ink-secondary", ELEVATED_FLOAT, ELEVATED_HOVER)}>
      <MessagesSquare size={14} /><span className="truncate">DSH：{data ? title : "会话"}</span>
    </button>
    {open && <div role="dialog" aria-label="选择 DSH 会话" onKeyDown={event => { if (event.key === "Escape") setOpen(false); }}
      className="absolute right-0 top-10 z-50 w-[min(26rem,calc(100vw-2rem))] rounded-xl border border-hairline bg-raised p-3 text-[13px] text-ink shadow-xl">
      <div className="mb-2 flex items-center justify-between gap-2"><strong>DSH 会话</strong><div className="flex gap-2">
        <button type="button" aria-label="刷新 DSH 会话" disabled={loading} onClick={() => void load()}><RefreshCw size={15} /></button>
        <button type="button" aria-label="关闭 DSH 会话选择" onClick={() => setOpen(false)}><X size={16} /></button>
      </div></div>
      <p className="mb-2 text-[12px] text-ink-secondary">只更改当前对话的目标。模型、工具和审批沿用所选 DSH 会话。</p>
      <input aria-label="搜索 DSH 会话" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索会话名称或项目目录"
        className="mb-2 w-full rounded-md border border-hairline bg-inset px-2 py-1.5" />
      <button type="button" disabled={disabled} aria-pressed={data?.selectedSessionId === null} onClick={() => void load(null)}
        className="mb-2 w-full rounded-lg border border-hairline px-3 py-2 text-left hover:bg-inset disabled:opacity-50">默认 · {data?.sessions.find(s => s.sessionId === data.defaultSessionId)?.title || "AgentHarbor专用"}</button>
      <div className="max-h-72 space-y-1 overflow-y-auto">
        {rows.map(session => <button type="button" key={session.sessionId} disabled={disabled || !session.deliverable}
          aria-pressed={data?.selectedSessionId === session.sessionId} onClick={() => void load(session.sessionId)}
          className="block w-full rounded-lg px-3 py-2 text-left hover:bg-inset disabled:opacity-50">
          <span className="block truncate font-medium">{session.sessionId === data?.defaultSessionId ? session.title || "AgentHarbor专用" : sessionName(session)}{session.running ? " · 处理中" : ""}{data?.selectedSessionId === session.sessionId ? " · 已选择" : ""}</span>
          <span className="block truncate text-[11px] text-ink-secondary">{session.cwd}</span>
          {!session.deliverable && <span className="block text-[11px]">{session.reason || "不可投递"}</span>}
        </button>)}
        {!loading && rows.length === 0 && <p className="p-2 text-ink-secondary">没有匹配的会话</p>}
      </div>
      {(bot.busy || data?.pending) && <p role="status" className="mt-2 text-ink-secondary">当前请求尚未结束或待回读，暂不能切换目标。</p>}
      {data?.sessions.some(s => s.deliverable && !s.title) && <p className="mt-2 text-[11px] text-ink-secondary">部分会话未返回标题，按项目目录和编号显示。</p>}
      {loading && <p role="status" className="mt-2 text-ink-secondary">正在读取或保存…</p>}
      {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    </div>}
  </div>;
}
