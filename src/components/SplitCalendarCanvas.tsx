import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CalendarPlus,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  buildGoogleBusyPayload,
  buildOutlookBusyPayload,
  detectLegacySyncClutter,
  isStealthManagedEvent,
} from '../../shared/sanitizer';
import type {
  CalendarAccount,
  CalendarEvent,
  EventResponseStatus,
  EventShowAs,
  SyncLogEntry,
  SyncRule,
} from '../../shared/types';
import type { OAuthStatus, WorkspaceStats } from '../lib/api';
import {
  buildUtcIsoForDayHour,
  formatUtcTimeRange,
  getUtcDayKey,
  getUtcTodayAndTomorrowKeys,
  shiftIsoHours,
} from '../lib/date';
import { WebhookTelemetry } from './WebhookTelemetry';

interface SplitCalendarCanvasProps {
  accounts: CalendarAccount[];
  rules: SyncRule[];
  events: CalendarEvent[];
  logs: SyncLogEntry[];
  stats: WorkspaceStats;
  oauth: OAuthStatus;
  busyAction: string | null;
  onCreateEvent: (input: {
    accountId: string;
    title: string;
    description: string;
    location: string;
    attendees: string[];
    startIso: string;
    endIso: string;
    allDay: boolean;
    showAs: EventShowAs;
    responseStatus: EventResponseStatus;
  }) => Promise<void>;
  onUpdateEvent: (
    eventId: string,
    patch: {
      startIso?: string;
      endIso?: string;
      showAs?: EventShowAs;
      responseStatus?: EventResponseStatus;
    }
  ) => Promise<void>;
  onDeleteEvent: (eventId: string) => Promise<void>;
  onTestLoopGuard: (eventId?: string) => Promise<void>;
  onCleanupLegacy: () => Promise<void>;
  onRenewWatches: () => Promise<void>;
  onOpenConnectTab: () => void;
}

type DayFilter = 'all' | 'today' | 'tomorrow';

function ProviderLabel({ provider }: { provider: CalendarAccount['provider'] }) {
  return provider === 'google' ? (
    <span className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
      Google
    </span>
  ) : (
    <span className="inline-flex items-center rounded-md bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-800">
      Outlook
    </span>
  );
}

export function SplitCalendarCanvas({
  accounts,
  rules,
  events,
  logs,
  stats,
  busyAction,
  onCreateEvent,
  onUpdateEvent,
  onDeleteEvent,
  onTestLoopGuard,
  onCleanupLegacy,
  onRenewWatches,
  onOpenConnectTab,
}: SplitCalendarCanvasProps) {
  const days = useMemo(() => getUtcTodayAndTomorrowKeys(), []);
  const [dayFilter, setDayFilter] = useState<DayFilter>('all');
  const [showComposer, setShowComposer] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [accountId, setAccountId] = useState<string>(accounts[0]?.id ?? '');
  const [title, setTitle] = useState('Team Planning Call');
  const [description, setDescription] = useState(
    'Private notes and meeting link — hidden from other calendars.'
  );
  const [location, setLocation] = useState('Conference Room B');
  const [attendeesRaw, setAttendeesRaw] = useState('alex@acme.io, manager@acme.io');
  const [dayKey, setDayKey] = useState(days.todayKey);
  const [startHour, setStartHour] = useState(14);
  const [durationHours, setDurationHours] = useState(1);
  const [showAs, setShowAs] = useState<EventShowAs>('busy');
  const [responseStatus, setResponseStatus] = useState<EventResponseStatus>('accepted');
  const [allDay, setAllDay] = useState(false);

  const [inspectedEventId, setInspectedEventId] = useState<string | null>(null);

  const selectedAccountId = accounts.some((a) => a.id === accountId)
    ? accountId
    : accounts[0]?.id ?? '';

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  const inspectedPair = useMemo(() => {
    const fallbackMirror =
      events.find((e) => isStealthManagedEvent(e)) ?? events[0] ?? null;
    const chosen =
      events.find((e) => e.id === inspectedEventId) ?? fallbackMirror;
    if (!chosen) return null;

    if (isStealthManagedEvent(chosen) && chosen.stealthMirrorMeta) {
      const originEvent = events.find(
        (e) =>
          e.accountId === chosen.stealthMirrorMeta?.originAccountId &&
          e.externalEventId === chosen.stealthMirrorMeta?.originEventId
      );
      const targetAccount = accountMap.get(chosen.accountId);
      const rule = rules.find((r) => r.id === chosen.stealthMirrorMeta?.ruleId);
      const samplePayload =
        originEvent && rule && targetAccount
          ? targetAccount.provider === 'google'
            ? buildGoogleBusyPayload(originEvent, rule)
            : buildOutlookBusyPayload(originEvent, rule)
          : undefined;
      return { sourceEvent: originEvent ?? chosen, mirrorEvent: chosen, targetAccount, samplePayload };
    }

    const mirrorChild = events.find(
      (e) =>
        isStealthManagedEvent(e) &&
        e.stealthMirrorMeta?.originAccountId === chosen.accountId &&
        e.stealthMirrorMeta?.originEventId === chosen.externalEventId
    );
    const targetAccount = mirrorChild
      ? accountMap.get(mirrorChild.accountId)
      : accountMap.get(chosen.accountId);
    const rule = mirrorChild
      ? rules.find((r) => r.id === mirrorChild.stealthMirrorMeta?.ruleId)
      : rules.find((r) => r.sourceAccountId === chosen.accountId);
    const samplePayload =
      rule && targetAccount
        ? targetAccount.provider === 'google'
          ? buildGoogleBusyPayload(chosen, rule)
          : buildOutlookBusyPayload(chosen, rule)
        : undefined;

    return {
      sourceEvent: chosen,
      mirrorEvent: mirrorChild ?? null,
      targetAccount,
      samplePayload,
    };
  }, [events, inspectedEventId, accountMap, rules]);

  async function handleComposerSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedAccountId || !title.trim()) return;
    const startIso = allDay
      ? buildUtcIsoForDayHour(dayKey, 0, 0)
      : buildUtcIsoForDayHour(dayKey, startHour, 0);
    const endIso = allDay
      ? buildUtcIsoForDayHour(dayKey, 23, 59)
      : buildUtcIsoForDayHour(dayKey, startHour + durationHours, 0);

    await onCreateEvent({
      accountId: selectedAccountId,
      title: title.trim(),
      description: description.trim(),
      location: location.trim(),
      attendees: attendeesRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      startIso,
      endIso,
      allDay,
      showAs,
      responseStatus,
    });
    setShowComposer(false);
  }

  async function handleQuickPrivateMeeting() {
    if (!selectedAccountId) return;
    await onCreateEvent({
      accountId: selectedAccountId,
      title: 'Private Doctor Appointment',
      description: 'Personal notes — never shown on work calendars.',
      location: 'Downtown Clinic',
      attendees: ['clinic@example.com'],
      startIso: buildUtcIsoForDayHour(days.todayKey, 15, 0),
      endIso: buildUtcIsoForDayHour(days.todayKey, 16, 0),
      allDay: false,
      showAs: 'busy',
      responseStatus: 'accepted',
    });
  }

  function handleInspectEvent(eventId: string) {
    setInspectedEventId(eventId);
    setShowAdvanced(true);
  }

  function filterEventsForAccount(accId: string): CalendarEvent[] {
    return events
      .filter((evt) => {
        if (evt.accountId !== accId) return false;
        const evtDay = getUtcDayKey(evt.startIso);
        if (dayFilter === 'today') return evtDay === days.todayKey;
        if (dayFilter === 'tomorrow') return evtDay === days.tomorrowKey;
        return true;
      })
      .sort((a, b) => a.startIso.localeCompare(b.startIso));
  }

  return (
    <div className="space-y-6">
      {/* Plain-English Intro + Primary Action + 1-2-3 Guide */}
      <section className="rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xs">
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
          <div className="max-w-2xl">
            <h1 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
              Private calendar sync, made simple
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              Keep your work and personal calendars in sync automatically — other calendars only
              see &ldquo;Busy&rdquo;, never your private event titles. 100% free.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onOpenConnectTab}
              className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-slate-800"
            >
              <Plus className="h-4 w-4 text-emerald-400" />
              <span>Connect a calendar</span>
            </button>
            <button
              type="button"
              onClick={() => setShowComposer((prev) => !prev)}
              disabled={accounts.length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <CalendarPlus className="h-4 w-4 text-slate-500" />
              <span>Add test event</span>
            </button>
          </div>
        </div>

        {/* Simple Visual 1-2-3 Guide */}
        <div className="mt-6 grid grid-cols-1 gap-3 border-t border-slate-100 pt-5 md:grid-cols-3">
          <div className="flex items-start gap-3 rounded-xl bg-slate-50/80 p-3.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-bold text-white">
              1
            </span>
            <div>
              <p className="text-xs font-semibold text-slate-900">Connect your calendars</p>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                Link Google or Outlook calendars — unlimited accounts, $0 forever.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3 rounded-xl bg-slate-50/80 p-3.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-bold text-white">
              2
            </span>
            <div>
              <p className="text-xs font-semibold text-slate-900">Pick which calendars sync</p>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                Choose one-way or two-way sync pairs in the Sync Rules tab.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3 rounded-xl bg-slate-50/80 p-3.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold text-white">
              3
            </span>
            <div>
              <p className="text-xs font-semibold text-slate-900">Stay private automatically</p>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                Other calendars only see a locked &ldquo;Busy&rdquo; block — never titles or notes.
              </p>
            </div>
          </div>
        </div>

        {/* Calm Calendar Bridge Summary */}
        {accounts.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-slate-50/50 px-4 py-3 text-xs text-slate-600">
            <div className="flex flex-wrap items-center gap-2">
              {accounts.map((acc, idx) => (
                <div key={acc.id} className="inline-flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-800">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: acc.color }}
                    />
                    {acc.label}
                  </span>
                  {idx < accounts.length - 1 && (
                    <ArrowLeftRight className="h-3.5 w-3.5 text-emerald-600" />
                  )}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <span className="font-medium text-slate-700">
                {stats.activeRuleCount} active sync pair{stats.activeRuleCount === 1 ? '' : 's'}
              </span>
              <span className="text-slate-300">·</span>
              <span className="font-medium text-emerald-700">
                100% Free (saves ~${stats.estimatedSyncGeneMonthlyUsd}/mo)
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Old Calendar Clutter Banner */}
      {stats.legacyClutterCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-950">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <p>
              <span className="font-semibold">
                {stats.legacyClutterCount} leftover event{stats.legacyClutterCount === 1 ? '' : 's'} from Reclaim.ai or SyncGene
              </span>{' '}
              found on your calendars. Remove them safely without touching your real meetings.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onCleanupLegacy()}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Remove old clutter</span>
          </button>
        </div>
      )}

      {/* Calendar Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1 shadow-2xs">
          {(
            [
              { id: 'all', label: 'Today & Tomorrow' },
              { id: 'today', label: days.todayLabel },
              { id: 'tomorrow', label: days.tomorrowLabel },
            ] as const
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => setDayFilter(option.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                dayFilter === option.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void handleQuickPrivateMeeting()}
          disabled={busyAction !== null || accounts.length === 0}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-2xs hover:bg-slate-50 disabled:opacity-50"
        >
          <Zap className="h-3.5 w-3.5 text-emerald-600" />
          <span>Try a sample private meeting</span>
        </button>
      </div>

      {/* Inline Event Composer */}
      {showComposer && (
        <form
          onSubmit={(e) => void handleComposerSubmit(e)}
          className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
        >
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Add a calendar event</h2>
              <p className="text-xs text-slate-500">
                Create an event on one calendar to watch a private &ldquo;Busy&rdquo; block appear on synced calendars.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowComposer(false)}
              className="rounded-lg px-2.5 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              Close
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Calendar</span>
              <select
                value={selectedAccountId}
                onChange={(e) => setAccountId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.label} ({acc.provider === 'google' ? 'Google' : 'Outlook'})
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs sm:col-span-2">
              <span className="mb-1 block font-medium text-slate-700">
                Event title (kept private on this calendar)
              </span>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
                placeholder="e.g., Doctor Appointment"
              />
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Day</span>
              <select
                value={dayKey}
                onChange={(e) => setDayKey(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              >
                <option value={days.todayKey}>{days.todayLabel}</option>
                <option value={days.tomorrowKey}>{days.tomorrowLabel}</option>
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Start time (UTC)</span>
              <select
                value={startHour}
                disabled={allDay}
                onChange={(e) => setStartHour(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40 disabled:bg-slate-100"
              >
                {Array.from({ length: 14 }, (_, idx) => idx + 7).map((hr) => (
                  <option key={hr} value={hr}>
                    {String(hr).padStart(2, '0')}:00 UTC
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Length</span>
              <select
                value={durationHours}
                disabled={allDay}
                onChange={(e) => setDurationHours(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40 disabled:bg-slate-100"
              >
                <option value={1}>1 hour</option>
                <option value={2}>2 hours</option>
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Availability</span>
              <select
                value={showAs}
                onChange={(e) => setShowAs(e.target.value as EventShowAs)}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              >
                <option value="busy">Busy (syncs to other calendars)</option>
                <option value="oof">Out of office (syncs)</option>
                <option value="free">Free (skipped automatically)</option>
                <option value="tentative">Tentative (syncs)</option>
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">RSVP</span>
              <select
                value={responseStatus}
                onChange={(e) =>
                  setResponseStatus(e.target.value as EventResponseStatus)
                }
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              >
                <option value="accepted">Accepted</option>
                <option value="declined">Declined (skipped automatically)</option>
              </select>
            </label>

            <label className="text-xs sm:col-span-2">
              <span className="mb-1 block font-medium text-slate-700">
                Notes (never shared)
              </span>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              />
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Location (never shared)</span>
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              />
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-medium text-slate-700">Guests (never shared)</span>
              <input
                type="text"
                value={attendeesRaw}
                onChange={(e) => setAttendeesRaw(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40"
              />
            </label>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3.5">
            <label className="inline-flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={allDay}
                onChange={(e) => setAllDay(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-slate-900"
              />
              <span>All-day event (skipped by default)</span>
            </label>

            <button
              type="submit"
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Zap className="h-3.5 w-3.5 text-emerald-400" />
              <span>Save and sync</span>
            </button>
          </div>
        </form>
      )}

      {/* Side-by-Side Connected Calendars */}
      {accounts.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
          <p className="text-base font-semibold text-slate-900">
            No calendars connected yet
          </p>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-slate-500">
            Connect two or more Google or Outlook calendars to keep your availability in sync
            privately — completely free forever.
          </p>
          <button
            type="button"
            onClick={onOpenConnectTab}
            className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Plus className="h-4 w-4 text-emerald-400" />
            <span>Connect your first calendar</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          {accounts.map((acc) => {
            const accEvents = filterEventsForAccount(acc.id);
            const outboundRules = rules.filter(
              (r) => r.sourceAccountId === acc.id && r.enabled
            );

            return (
              <div
                key={acc.id}
                className="flex flex-col rounded-2xl border border-slate-200/90 bg-white shadow-xs"
              >
                {/* Calendar Column Header */}
                <div className="border-b border-slate-100 px-4 py-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: acc.color }}
                        />
                        <h2 className="truncate text-sm font-semibold text-slate-900">
                          {acc.label}
                        </h2>
                        <ProviderLabel provider={acc.provider} />
                      </div>
                      <p className="mt-0.5 truncate text-xs text-slate-500">{acc.email}</p>
                    </div>

                    <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                      {acc.mode === 'oauth' ? 'Connected' : 'Demo'}
                    </span>
                  </div>

                  <p className="mt-2 text-xs text-slate-500">
                    Syncs to {outboundRules.length} calendar{outboundRules.length === 1 ? '' : 's'} ·{' '}
                    {accEvents.length} event{accEvents.length === 1 ? '' : 's'}
                  </p>
                </div>

                {/* Calendar Events List */}
                <div className="flex-1 space-y-3 p-3.5">
                  {accEvents.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                      No events scheduled for this view.
                    </div>
                  ) : (
                    accEvents.map((evt) => {
                      const isMirror = isStealthManagedEvent(evt);
                      const legacySource = detectLegacySyncClutter(evt);
                      const dayTag =
                        getUtcDayKey(evt.startIso) === days.todayKey
                          ? 'Today'
                          : getUtcDayKey(evt.startIso) === days.tomorrowKey
                          ? 'Tomorrow'
                          : getUtcDayKey(evt.startIso);
                      const timeText = formatUtcTimeRange(
                        evt.startIso,
                        evt.endIso,
                        evt.allDay
                      );

                      if (isMirror) {
                        const originAcc = evt.stealthMirrorMeta
                          ? accountMap.get(evt.stealthMirrorMeta.originAccountId)
                          : undefined;

                        return (
                          <div
                            key={evt.id}
                            className="stealth-hatch rounded-xl border border-slate-800 bg-slate-900 p-3.5 text-white shadow-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <Lock className="h-3.5 w-3.5 text-emerald-400" />
                                <span className="text-xs font-semibold">{evt.title}</span>
                              </div>
                              <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                                Private · Locked
                              </span>
                            </div>

                            <p className="mt-1.5 flex items-center gap-1 text-[11px] text-slate-300">
                              <Clock className="h-3 w-3 text-slate-400" />
                              <span>
                                {dayTag} · {timeText}
                              </span>
                            </p>

                            {originAcc && (
                              <p className="mt-1 text-[11px] text-slate-400">
                                From {originAcc.label} — title and details hidden
                              </p>
                            )}

                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  void onUpdateEvent(evt.id, {
                                    startIso: shiftIsoHours(evt.startIso, 1),
                                    endIso: shiftIsoHours(evt.endIso, 1),
                                  })
                                }
                                disabled={busyAction !== null}
                                className="rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                              >
                                Test edit lock
                              </button>

                              <button
                                type="button"
                                onClick={() => handleInspectEvent(evt.id)}
                                className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium text-emerald-300 hover:bg-slate-700"
                              >
                                <Eye className="h-3 w-3" />
                                <span>Privacy details</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      if (legacySource) {
                        return (
                          <div
                            key={evt.id}
                            className="rounded-xl border border-dashed border-amber-300 bg-amber-50/70 p-3.5 text-xs"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="font-semibold text-amber-950">{evt.title}</span>
                              <span className="shrink-0 rounded-md bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
                                {legacySource === 'reclaim' ? 'Reclaim.ai' : 'SyncGene'}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] text-amber-800">
                              {dayTag} · {timeText}
                            </p>
                            <div className="mt-2.5">
                              <button
                                type="button"
                                onClick={() => void onCleanupLegacy()}
                                disabled={busyAction !== null}
                                className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>Remove old clutter</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={evt.id}
                          className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs transition hover:border-slate-300"
                          style={{ borderLeftWidth: '4px', borderLeftColor: acc.color }}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900">
                              {evt.title}
                            </span>
                            <span
                              className={`shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium capitalize ${
                                evt.showAs === 'free'
                                  ? 'bg-slate-100 text-slate-600'
                                  : 'bg-sky-50 text-sky-700'
                              }`}
                            >
                              {evt.showAs === 'oof' ? 'Out of office' : evt.showAs}
                            </span>
                          </div>

                          <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
                            <Clock className="h-3 w-3" />
                            <span>
                              {dayTag} · {timeText}
                            </span>
                          </p>

                          {evt.location && (
                            <p className="mt-1 truncate text-[11px] text-slate-500">
                              {evt.location}
                            </p>
                          )}

                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void onUpdateEvent(evt.id, {
                                  startIso: shiftIsoHours(evt.startIso, 1),
                                  endIso: shiftIsoHours(evt.endIso, 1),
                                })
                              }
                              disabled={busyAction !== null}
                              className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                            >
                              Move +1h
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                void onUpdateEvent(evt.id, {
                                  showAs: evt.showAs === 'free' ? 'busy' : 'free',
                                })
                              }
                              disabled={busyAction !== null}
                              className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                            >
                              {evt.showAs === 'free' ? 'Mark Busy' : 'Mark Free'}
                            </button>

                            <button
                              type="button"
                              onClick={() => void onDeleteEvent(evt.id)}
                              disabled={busyAction !== null}
                              aria-label={`Delete ${evt.title}`}
                              className="ml-auto inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Collapsible Advanced Details Drawer */}
      <section className="rounded-2xl border border-slate-200 bg-white shadow-xs">
        <button
          type="button"
          onClick={() => setShowAdvanced((prev) => !prev)}
          aria-expanded={showAdvanced}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left hover:bg-slate-50/70"
        >
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-4.5 w-4.5 text-emerald-600" />
            <div>
              <span className="block text-sm font-semibold text-slate-900">
                Advanced details
              </span>
              <span className="block text-xs text-slate-500">
                Sync logs ({logs.length}), privacy payload preview, and loop protection check
              </span>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700">
            <span>{showAdvanced ? 'Hide' : 'Show'}</span>
            {showAdvanced ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </span>
        </button>

        {showAdvanced && (
          <div className="space-y-4 border-t border-slate-200 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 px-4 py-3 text-xs text-slate-600">
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  Average sync speed:{' '}
                  <strong className="font-mono text-slate-900">{stats.avgLatencyMs}ms</strong>
                </span>
                <span>
                  Private details leaked:{' '}
                  <strong className="font-mono text-emerald-700">{stats.leaksCount}</strong>
                </span>
                <span>
                  Loops prevented:{' '}
                  <strong className="font-mono text-slate-900">{stats.loopsBlocked}</strong>
                </span>
              </div>

              <button
                type="button"
                onClick={() => void onTestLoopGuard()}
                disabled={busyAction !== null || stats.mirroredBlockCount === 0}
                className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-medium text-teal-800 hover:bg-teal-100 disabled:opacity-40"
              >
                Test loop protection
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <div className="flex h-7 w-7 items-center justify-center rounded-md bg-slate-900 text-emerald-400">
                      <Lock className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">
                        Privacy payload preview
                      </h3>
                      <p className="text-xs text-slate-500">
                        Original private event vs exact data sent to the other calendar
                      </p>
                    </div>
                  </div>
                </div>

                {inspectedPair ? (
                  <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2">
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                      <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-slate-700">
                        <span>Original event (stays private)</span>
                        <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                      </div>
                      <pre className="max-h-60 overflow-auto font-mono text-[10px] leading-relaxed text-slate-800">
                        {JSON.stringify(
                          {
                            title: inspectedPair.sourceEvent.title,
                            description: inspectedPair.sourceEvent.description,
                            location: inspectedPair.sourceEvent.location,
                            attendees: inspectedPair.sourceEvent.attendees,
                            showAs: inspectedPair.sourceEvent.showAs,
                            startIso: inspectedPair.sourceEvent.startIso,
                            endIso: inspectedPair.sourceEvent.endIso,
                          },
                          null,
                          2
                        )}
                      </pre>
                    </div>

                    <div className="rounded-lg border border-slate-800 bg-slate-900 p-3 text-xs text-white">
                      <div className="mb-1.5 text-xs font-semibold text-emerald-400">
                        Sent to{' '}
                        {inspectedPair.targetAccount?.provider === 'outlook'
                          ? 'Outlook'
                          : 'Google Calendar'}
                      </div>
                      <pre className="max-h-60 overflow-auto font-mono text-[10px] leading-relaxed text-emerald-300">
                        {JSON.stringify(
                          inspectedPair.samplePayload ?? {
                            summary: inspectedPair.mirrorEvent?.title ?? 'Busy',
                            description: '',
                            location: '',
                            attendees: [],
                            visibility: 'private',
                            locked: true,
                          },
                          null,
                          2
                        )}
                      </pre>
                    </div>
                  </div>
                ) : (
                  <div className="p-6 text-center text-xs text-slate-500">
                    Click &ldquo;Privacy details&rdquo; on any synced Busy block to inspect what gets sent.
                  </div>
                )}
              </section>

              <WebhookTelemetry
                accounts={accounts}
                logs={logs}
                onRenewWatches={() => void onRenewWatches()}
                busyAction={busyAction}
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
