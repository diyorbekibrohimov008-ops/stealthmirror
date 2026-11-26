import {
  Calendar,
  GitBranch,
  Plus,
  RotateCcw,
  Shield,
  Sparkles,
} from 'lucide-react';
import type { Workspace } from '../../shared/types';
import type { WorkspaceStats } from '../lib/api';

export type ActiveTab = 'workspace' | 'matrix' | 'pricing';

interface NavbarProps {
  workspace: Workspace;
  stats: WorkspaceStats;
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  workspaceIds: string[];
  onSwitchWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: () => void;
  onResetDemo: () => void;
  busyAction: string | null;
}

export function Navbar({
  workspace,
  stats,
  activeTab,
  onSelectTab,
  workspaceIds,
  onSwitchWorkspace,
  onCreateWorkspace,
  onResetDemo,
  busyAction,
}: NavbarProps) {
  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof Calendar; badge?: number }> = [
    { id: 'workspace', label: 'Calendar View', icon: Calendar },
    { id: 'matrix', label: 'Sync Rules', icon: GitBranch, badge: stats.activeRuleCount },
    {
      id: 'pricing',
      label: 'Clean Up & Info',
      icon: Sparkles,
      badge: stats.legacyClutterCount > 0 ? stats.legacyClutterCount : undefined,
    },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/90 bg-white/95 backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
        <button
          type="button"
          onClick={() => onSelectTab('workspace')}
          className="flex items-center gap-2.5 text-left"
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-white shadow-xs">
            <Shield className="h-4.5 w-4.5 text-emerald-400" />
          </div>
          <div>
            <span className="block text-sm font-bold tracking-tight text-slate-900 sm:text-base">
              StealthMirror
            </span>
            <span className="block text-xs text-slate-500">
              Private calendar sync · 100% free
            </span>
          </div>
        </button>

        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-1 rounded-xl bg-slate-100 p-1"
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                      item.id === 'pricing'
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-slate-200/80 text-slate-700'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-2">
          <div className="hidden items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs md:flex">
            <select
              aria-label="Workspace selector"
              value={workspace.id}
              onChange={(e) => onSwitchWorkspace(e.target.value)}
              className="rounded bg-transparent font-medium text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/60"
            >
              {workspaceIds.map((id) => (
                <option key={id} value={id}>
                  {id === 'demo' ? 'Demo workspace' : id}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={onCreateWorkspace}
              title="Start a blank workspace"
              className="rounded p-0.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => onSelectTab('pricing')}
            className="hidden rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 xl:inline-flex"
          >
            100% Free · Unlimited
          </button>

          {workspace.id === 'demo' && (
            <button
              type="button"
              onClick={onResetDemo}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset demo</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
