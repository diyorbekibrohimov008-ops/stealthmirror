import { useMemo, useState } from 'react';
import { Check, CheckCircle2, Shield, Sparkles, Trash2 } from 'lucide-react';
import { detectLegacySyncClutter } from '../../shared/sanitizer';
import type { BillingPlan, CalendarEvent } from '../../shared/types';

interface MigrationAndPricingProps {
  events: CalendarEvent[];
  currentPlan: BillingPlan;
  busyAction: string | null;
  onCleanupLegacy: () => Promise<void>;
  onSelectPlan: (plan: BillingPlan) => Promise<void>;
}

const COMPARISON_ROWS = [
  {
    feature: 'How it works',
    stealth: 'Mirrors private, locked "Busy" blocks across your calendars without rearranging your day',
    reclaim: 'Takes over your schedule and automatically moves tasks and habits around',
    syncgene: 'Older folder-by-folder sync bridge with multi-step setup',
  },
  {
    feature: 'Sync speed',
    stealth: 'Instant automatic updates as soon as an event changes',
    reclaim: 'Background rescheduling cycles',
    syncgene: '15–30 minute polling delay before updates appear',
  },
  {
    feature: 'Privacy',
    stealth: 'Never copies titles, notes, locations, or guest lists',
    reclaim: 'Adds habit blocks and labels onto your calendar',
    syncgene: 'Often adds sync tags to event titles',
  },
  {
    feature: 'Cost & connected calendars',
    stealth: '100% Free forever ($0/mo) — unlimited Google & Outlook calendars, no credit card',
    reclaim: 'Paid monthly plans per seat for full features',
    syncgene: 'Charges extra for each pair of calendars',
  },
];

export function MigrationAndPricing({
  events,
  currentPlan,
  busyAction,
  onCleanupLegacy,
  onSelectPlan,
}: MigrationAndPricingProps) {
  const [calendarCount, setCalendarCount] = useState(4);

  const clutterEvents = useMemo(
    () =>
      events
        .map((evt) => ({ evt, source: detectLegacySyncClutter(evt) }))
        .filter((item): item is { evt: CalendarEvent; source: 'reclaim' | 'syncgene' } =>
          item.source !== null
        ),
    [events]
  );

  const pairCount = Math.floor((calendarCount * (calendarCount - 1)) / 2);
  const estimatedSyncGeneMonthly = pairCount * 10;

  return (
    <div className="space-y-6">
      {/* Clean Up Old Calendar Clutter */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-base font-bold text-slate-900">
              Clean up old calendar clutter
            </h1>
            <p className="mt-0.5 text-xs text-slate-500">
              Switching from Reclaim.ai or SyncGene? Remove leftover auto-created blocks in one
              click without touching your real meetings.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void onCleanupLegacy()}
            disabled={busyAction !== null || clutterEvents.length === 0}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5 text-amber-400" />
            <span>
              {clutterEvents.length > 0
                ? `Remove ${clutterEvents.length} old item${clutterEvents.length === 1 ? '' : 's'}`
                : 'Your calendars are clean'}
            </span>
          </button>
        </div>

        {clutterEvents.length > 0 ? (
          <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {clutterEvents.map(({ evt, source }) => (
              <div
                key={evt.id}
                className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-amber-950">{evt.title}</span>
                  <span className="rounded-md bg-amber-200/70 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                    {source === 'reclaim' ? 'Reclaim.ai' : 'SyncGene'}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-amber-800">{evt.description}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800">
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            <span>No leftover Reclaim.ai or SyncGene blocks remain on any connected calendar.</span>
          </div>
        )}
      </section>

      {/* 100% Free Forever Plan & Savings Calculator */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* 100% Free Forever Plan */}
        <section className="flex flex-col justify-between rounded-2xl border border-emerald-600 bg-slate-900 p-6 text-white shadow-xs ring-2 ring-emerald-500/80 lg:col-span-2">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-base font-bold text-white">
                <Sparkles className="h-4 w-4 text-emerald-400" />
                Free Forever Unlimited Plan
              </span>
              <span className="rounded-full bg-emerald-500 px-3 py-0.5 text-xs font-semibold text-slate-950">
                100% Free · All features included
              </span>
            </div>

            <div className="mt-4 flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-4xl font-extrabold text-white">$0</span>
              <span className="text-xs text-slate-300">
                /month · forever · unlimited calendars · no credit card required
              </span>
            </div>

            <p className="mt-2.5 text-xs leading-relaxed text-slate-300">
              Every workspace includes unlimited Google and Outlook calendar connections, instant
              syncing, and full privacy protection at $0/month.
            </p>

            <ul className="mt-5 grid grid-cols-1 gap-2.5 text-xs text-slate-200 sm:grid-cols-2">
              {[
                'Unlimited Google & Outlook calendars',
                'Instant automatic syncing when meetings change',
                'Private, locked "Busy" blocks with zero title leaks',
                'Built-in protection against duplicate sync loops',
                '1-click Reclaim.ai & SyncGene clutter cleaner',
                'No trials, no paywalls, and $0 per-pair fees',
              ].map((perk) => (
                <li key={perk} className="flex items-start gap-2">
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span>{perk}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-4">
            <div className="flex items-center gap-2 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>
                {currentPlan === 'free'
                  ? 'Active on your workspace — $0/month forever'
                  : 'Ready to confirm your Free Unlimited Plan'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void onSelectPlan('free')}
              disabled={busyAction !== null || currentPlan === 'free'}
              className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-75"
            >
              {currentPlan === 'free'
                ? 'Active ($0/mo Free Forever)'
                : 'Activate Free Plan'}
            </button>
          </div>
        </section>

        {/* Interactive Cost Savings Calculator */}
        <section className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
              <Shield className="h-4 w-4 text-emerald-600" />
              <span>Savings calculator</span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Syncing {calendarCount} calendars together takes{' '}
              <span className="font-mono font-semibold text-slate-900">{pairCount}</span>{' '}
              two-way sync pairs.
            </p>

            <div className="mt-4">
              <div className="flex items-center justify-between text-xs font-medium text-slate-700">
                <span>Calendars to sync:</span>
                <span className="font-mono text-sm font-bold text-slate-900">
                  {calendarCount} calendars
                </span>
              </div>
              <input
                type="range"
                min={2}
                max={10}
                value={calendarCount}
                onChange={(e) => setCalendarCount(Number(e.target.value))}
                className="mt-2 w-full accent-slate-900"
              />
            </div>

            <div className="mt-4 space-y-2.5 rounded-xl bg-slate-50 p-3.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">SyncGene ({pairCount} pairs)</span>
                <span className="font-mono font-bold text-rose-600">
                  ${estimatedSyncGeneMonthly}/mo
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Reclaim.ai / OneCal paid plans</span>
                <span className="font-mono font-semibold text-slate-700">$10–$30/mo</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">StealthMirror Unlimited</span>
                <span className="font-mono font-bold text-emerald-700">$0/mo (Free)</span>
              </div>
              <div className="border-t border-slate-200 pt-2.5 text-xs font-semibold text-slate-800">
                Yearly savings vs per-pair tools (100% saved):{' '}
                <span className="font-mono text-emerald-700">
                  ${estimatedSyncGeneMonthly * 12}/yr
                </span>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[11px] text-slate-400">
            Estimated using $10/pair/month SyncGene pricing and typical paid plans for Reclaim.ai
            and OneCal.
          </p>
        </section>
      </div>

      {/* Competitor Comparison */}
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-200 px-5 py-3.5">
          <h2 className="text-sm font-bold text-slate-900">
            How StealthMirror compares
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                <th className="px-4 py-3 font-medium">What matters</th>
                <th className="px-4 py-3 font-bold text-slate-900">StealthMirror</th>
                <th className="px-4 py-3 font-medium">Reclaim.ai</th>
                <th className="px-4 py-3 font-medium">SyncGene</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {COMPARISON_ROWS.map((row) => (
                <tr key={row.feature} className="align-top">
                  <td className="px-4 py-3.5 font-semibold text-slate-800">{row.feature}</td>
                  <td className="bg-emerald-50/40 px-4 py-3.5 font-medium text-slate-900">
                    {row.stealth}
                  </td>
                  <td className="px-4 py-3.5 text-slate-600">{row.reclaim}</td>
                  <td className="px-4 py-3.5 text-slate-600">{row.syncgene}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
