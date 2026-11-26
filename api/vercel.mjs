// netlify/lib/router.ts
import { z } from "zod";

// shared/sanitizer.ts
var STEALTH_OUTLOOK_MANAGED_PROP_ID = "String {66f5a359-4659-4830-9070-00047ec6ac6e} Name stealthMirrorManaged";
var STEALTH_OUTLOOK_EXT_PROP_ID = "String {66f5a359-4659-4830-9070-00047ec6ac6e} Name stealthMirrorMeta";
var SAFE_BUSY_LABELS = /* @__PURE__ */ new Set(["Busy", "Busy \u2014 Blocked", "Unavailable", "Private Block"]);
function resolveSafeBusyTitle(rawTitle) {
  const trimmed = rawTitle?.trim() ?? "";
  if (!trimmed) return "Busy";
  if (SAFE_BUSY_LABELS.has(trimmed)) return trimmed;
  return trimmed.slice(0, 24);
}
function computeEventFingerprint(event, rule) {
  const label = resolveSafeBusyTitle(rule.busyTitle);
  return [
    event.startIso,
    event.endIso,
    event.allDay ? "1" : "0",
    label,
    rule.lockMirrored ? "L" : "U"
  ].join("|");
}
function isStealthManagedEvent(event) {
  return event.stealthMirrorMeta?.managed === true;
}
function sanitizeEventForMirror(sourceEvent, rule, existingId, existingExternalId) {
  const safeTitle = resolveSafeBusyTitle(rule.busyTitle);
  const fingerprint = computeEventFingerprint(sourceEvent, rule);
  const externalEventId = existingExternalId ?? `sm_${rule.targetAccountId}_${sourceEvent.externalEventId}`;
  return {
    id: existingId ?? `evt_${externalEventId}`,
    accountId: rule.targetAccountId,
    externalEventId,
    title: safeTitle,
    description: "",
    location: "",
    attendees: [],
    startIso: sourceEvent.startIso,
    endIso: sourceEvent.endIso,
    allDay: sourceEvent.allDay,
    showAs: "busy",
    visibility: "private",
    responseStatus: "accepted",
    locked: rule.lockMirrored,
    stealthMirrorMeta: {
      managed: true,
      originAccountId: sourceEvent.accountId,
      originEventId: sourceEvent.externalEventId,
      ruleId: rule.id,
      fingerprint
    },
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function buildGoogleBusyPayload(sourceEvent, rule) {
  const safeTitle = resolveSafeBusyTitle(rule.busyTitle);
  const fingerprint = computeEventFingerprint(sourceEvent, rule);
  return {
    summary: safeTitle,
    description: "",
    location: "",
    visibility: "private",
    transparency: "opaque",
    locked: rule.lockMirrored,
    guestsCanModify: false,
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
    start: sourceEvent.allDay ? { date: sourceEvent.startIso.slice(0, 10) } : { dateTime: sourceEvent.startIso },
    end: sourceEvent.allDay ? { date: sourceEvent.endIso.slice(0, 10) } : { dateTime: sourceEvent.endIso },
    extendedProperties: {
      private: {
        stealthMirrorManaged: "true",
        stealthMirrorOriginAccountId: sourceEvent.accountId,
        stealthMirrorOriginEventId: sourceEvent.externalEventId,
        stealthMirrorRuleId: rule.id,
        stealthMirrorFingerprint: fingerprint
      }
    }
  };
}
function buildOutlookBusyPayload(sourceEvent, rule) {
  const safeTitle = resolveSafeBusyTitle(rule.busyTitle);
  const fingerprint = computeEventFingerprint(sourceEvent, rule);
  const packedMeta = [
    "true",
    sourceEvent.accountId,
    sourceEvent.externalEventId,
    rule.id,
    fingerprint
  ].join("|");
  return {
    subject: safeTitle,
    body: { contentType: "text", content: "" },
    location: { displayName: "" },
    attendees: [],
    sensitivity: "private",
    showAs: "busy",
    isAllDay: sourceEvent.allDay,
    isReminderOn: false,
    hideAttendees: true,
    start: { dateTime: sourceEvent.startIso, timeZone: "UTC" },
    end: { dateTime: sourceEvent.endIso, timeZone: "UTC" },
    singleValueExtendedProperties: [
      {
        id: STEALTH_OUTLOOK_MANAGED_PROP_ID,
        value: "true"
      },
      {
        id: STEALTH_OUTLOOK_EXT_PROP_ID,
        value: packedMeta
      }
    ]
  };
}
function detectLegacySyncClutter(event) {
  if (isStealthManagedEvent(event)) return null;
  const hay = `${event.title}
${event.description}`.toLowerCase();
  if (hay.includes("[reclaim") || hay.includes("reclaim.ai") || hay.includes("managed by reclaim")) {
    return "reclaim";
  }
  if (hay.includes("syncgene") || hay.includes("synced via syncgene")) {
    return "syncgene";
  }
  return null;
}

// shared/syncEngine.ts
function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
}
function getSkipReason(event, rule) {
  if (event.deleted) return "Source event deleted";
  if (rule.skipFreeEvents && event.showAs === "free") {
    return "Source event marked as Free (transparent)";
  }
  if (rule.skipDeclinedEvents && event.responseStatus === "declined") {
    return "Attendee declined source event";
  }
  if (rule.skipAllDayEvents && event.allDay) {
    return "All-day event skipped by rule policy";
  }
  return null;
}
var StealthSyncEngine = class {
  constructor(port) {
    this.port = port;
  }
  async processEventChange(workspaceId, sourceEvent) {
    const startedAt = performance.now();
    const summary = {
      created: 0,
      updated: 0,
      deleted: 0,
      skippedLoop: 0,
      skippedPolicy: 0,
      errors: 0
    };
    const knownTarget = await this.port.isKnownMirroredTarget(
      workspaceId,
      sourceEvent.accountId,
      sourceEvent.externalEventId
    );
    if (isStealthManagedEvent(sourceEvent) || knownTarget) {
      summary.skippedLoop += 1;
      await this.port.appendLog({
        id: makeId("log"),
        workspaceId,
        sourceAccountId: sourceEvent.accountId,
        sourceEventId: sourceEvent.externalEventId,
        action: "skipped_loop",
        reason: "Loop guard triggered: stealthMirrorManaged=true",
        latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      return summary;
    }
    const rules = await this.port.getRulesForSource(workspaceId, sourceEvent.accountId);
    for (const rule of rules) {
      if (rule.targetAccountId === sourceEvent.accountId) continue;
      const targetAccount = await this.port.getAccount(rule.targetAccountId);
      if (!targetAccount) continue;
      const ruleStarted = performance.now();
      const existingMapping = await this.port.getMapping(
        workspaceId,
        rule.id,
        sourceEvent.externalEventId
      );
      const skipReason = getSkipReason(sourceEvent, rule);
      if (skipReason) {
        if (existingMapping) {
          await this.port.deleteDestinationBusyEvent(
            targetAccount,
            existingMapping.targetExternalEventId
          );
          await this.port.deleteMapping(existingMapping.id);
          summary.deleted += 1;
          await this.port.appendLog({
            id: makeId("log"),
            workspaceId,
            ruleId: rule.id,
            sourceAccountId: sourceEvent.accountId,
            targetAccountId: targetAccount.id,
            sourceEventId: sourceEvent.externalEventId,
            action: "deleted",
            reason: `Removed mirrored Busy block (${skipReason})`,
            latencyMs: Math.max(1, Math.round(performance.now() - ruleStarted)),
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          });
        } else {
          summary.skippedPolicy += 1;
          await this.port.appendLog({
            id: makeId("log"),
            workspaceId,
            ruleId: rule.id,
            sourceAccountId: sourceEvent.accountId,
            targetAccountId: targetAccount.id,
            sourceEventId: sourceEvent.externalEventId,
            action: "skipped_policy",
            reason: skipReason,
            latencyMs: Math.max(1, Math.round(performance.now() - ruleStarted)),
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          });
        }
        continue;
      }
      const fingerprint = computeEventFingerprint(sourceEvent, rule);
      if (existingMapping && existingMapping.fingerprint === fingerprint) {
        continue;
      }
      try {
        const upsertResult = await this.port.upsertDestinationBusyEvent(
          targetAccount,
          rule,
          sourceEvent,
          existingMapping?.targetExternalEventId
        );
        const nextMapping = {
          id: existingMapping?.id ?? makeId("map"),
          workspaceId,
          ruleId: rule.id,
          sourceAccountId: sourceEvent.accountId,
          sourceExternalEventId: sourceEvent.externalEventId,
          targetAccountId: targetAccount.id,
          targetExternalEventId: upsertResult.targetExternalEventId,
          fingerprint,
          updatedAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        await this.port.saveMapping(nextMapping);
        const action = existingMapping ? "updated" : "created";
        if (action === "updated") summary.updated += 1;
        else summary.created += 1;
        await this.port.appendLog({
          id: makeId("log"),
          workspaceId,
          ruleId: rule.id,
          sourceAccountId: sourceEvent.accountId,
          targetAccountId: targetAccount.id,
          sourceEventId: sourceEvent.externalEventId,
          action,
          reason: action === "created" ? `Mirrored private "${rule.busyTitle || "Busy"}" block to ${targetAccount.label}` : `Updated mirrored Busy block timing on ${targetAccount.label}`,
          latencyMs: Math.max(1, Math.round(performance.now() - ruleStarted)),
          payloadPreview: upsertResult.payloadPreview,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      } catch (err) {
        summary.errors += 1;
        await this.port.appendLog({
          id: makeId("log"),
          workspaceId,
          ruleId: rule.id,
          sourceAccountId: sourceEvent.accountId,
          targetAccountId: targetAccount.id,
          sourceEventId: sourceEvent.externalEventId,
          action: "error",
          reason: err instanceof Error ? err.message : "Unknown sync error",
          latencyMs: Math.max(1, Math.round(performance.now() - ruleStarted)),
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
    }
    return summary;
  }
};

// netlify/lib/env.ts
function getEnv(key) {
  try {
    if (typeof Netlify !== "undefined" && Netlify?.env?.get) {
      const val = Netlify.env.get(key);
      if (val !== void 0) return val;
    }
  } catch {
  }
  return typeof process !== "undefined" ? process.env[key] : void 0;
}
function getOAuthConfigStatus(origin) {
  const googleClientId = getEnv("GOOGLE_CLIENT_ID");
  const googleClientSecret = getEnv("GOOGLE_CLIENT_SECRET");
  const msClientId = getEnv("MICROSOFT_CLIENT_ID");
  const msClientSecret = getEnv("MICROSOFT_CLIENT_SECRET");
  const appUrl = getEnv("APP_URL") || origin || "http://localhost:5173";
  return {
    googleConfigured: Boolean(googleClientId && googleClientSecret),
    microsoftConfigured: Boolean(msClientId && msClientSecret),
    appUrl,
    googleCallbackUrl: `${appUrl}/api/oauth/google/callback`,
    microsoftCallbackUrl: `${appUrl}/api/oauth/microsoft/callback`,
    googleWebhookUrl: `${appUrl}/api/webhooks/google`,
    microsoftWebhookUrl: `${appUrl}/api/webhooks/microsoft`
  };
}

// netlify/lib/providers/google.ts
function buildGoogleAuthUrl(params) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set(
    "scope",
    [
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile"
    ].join(" ")
  );
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  return url.toString();
}
async function exchangeGoogleAuthCode(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: params.clientId,
      client_secret: params.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code"
    })
  });
  if (!res.ok) {
    throw new Error(`Google token exchange failed (${res.status})`);
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in
  };
}
async function refreshGoogleAccessToken(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: params.refreshToken,
      client_id: params.clientId,
      client_secret: params.clientSecret,
      grant_type: "refresh_token"
    })
  });
  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status})`);
  }
  const data = await res.json();
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}
async function fetchGoogleUserProfile(accessToken) {
  const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) throw new Error(`Google userinfo failed (${res.status})`);
  const data = await res.json();
  return data;
}
function parseGoogleWebhookHeaders(headers) {
  return {
    channelId: headers.get("x-goog-channel-id"),
    resourceId: headers.get("x-goog-resource-id"),
    resourceState: headers.get("x-goog-resource-state"),
    channelToken: headers.get("x-goog-channel-token")
  };
}
function googleEventToCanonical(accountId, raw) {
  const priv = raw.extendedProperties?.private;
  const managed = priv?.stealthMirrorManaged === "true";
  const allDay = Boolean(raw.start?.date && !raw.start?.dateTime);
  const startIso = raw.start?.dateTime ? new Date(raw.start.dateTime).toISOString() : raw.start?.date ? `${raw.start.date}T00:00:00.000Z` : (/* @__PURE__ */ new Date()).toISOString();
  const endIso = raw.end?.dateTime ? new Date(raw.end.dateTime).toISOString() : raw.end?.date ? `${raw.end.date}T00:00:00.000Z` : startIso;
  const selfAttendee = raw.attendees?.find((a) => a.self);
  const responseStatus = selfAttendee?.responseStatus ?? "accepted";
  return {
    id: `evt_${accountId}_${raw.id}`,
    accountId,
    externalEventId: raw.id,
    title: raw.summary ?? "(No title)",
    description: raw.description ?? "",
    location: raw.location ?? "",
    attendees: (raw.attendees ?? []).map((a) => a.email ?? "").filter(Boolean),
    startIso,
    endIso,
    allDay,
    showAs: raw.transparency === "transparent" ? "free" : "busy",
    visibility: raw.visibility === "private" || raw.visibility === "public" || raw.visibility === "confidential" ? raw.visibility : "default",
    responseStatus,
    locked: Boolean(raw.locked),
    stealthMirrorMeta: managed ? {
      managed: true,
      originAccountId: priv?.stealthMirrorOriginAccountId ?? "",
      originEventId: priv?.stealthMirrorOriginEventId ?? "",
      ruleId: priv?.stealthMirrorRuleId ?? "",
      fingerprint: priv?.stealthMirrorFingerprint ?? ""
    } : void 0,
    updatedAt: raw.updated ?? (/* @__PURE__ */ new Date()).toISOString(),
    deleted: raw.status === "cancelled"
  };
}
async function watchGoogleCalendar(params) {
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events/watch`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        id: params.channelId,
        type: "web_hook",
        address: params.webhookUrl,
        token: params.token
      })
    }
  );
  if (!res.ok) {
    throw new Error(`Google Calendar watch failed (${res.status})`);
  }
  const data = await res.json();
  return {
    resourceId: data.resourceId,
    expirationIso: new Date(Number(data.expiration)).toISOString()
  };
}
async function fetchGoogleIncrementalChanges(params) {
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events`
  );
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("showDeleted", "true");
  if (params.syncToken) {
    url.searchParams.set("syncToken", params.syncToken);
  } else {
    url.searchParams.set("timeMin", new Date(Date.now() - 24 * 36e5).toISOString());
    url.searchParams.set("maxResults", "100");
  }
  const res = await fetch(url.toString(), {
    headers: { authorization: `Bearer ${params.accessToken}` }
  });
  if (res.status === 410) {
    return { items: [], syncResetRequired: true };
  }
  if (!res.ok) {
    throw new Error(`Google Calendar list events failed (${res.status})`);
  }
  const data = await res.json();
  return {
    items: data.items ?? [],
    nextSyncToken: data.nextSyncToken
  };
}
async function upsertGoogleBusyEvent(targetAccount, rule, sourceEvent, existingTargetExternalId) {
  const payload = buildGoogleBusyPayload(sourceEvent, rule);
  if (!targetAccount.accessToken) {
    throw new Error("Google account missing accessToken");
  }
  const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(targetAccount.calendarId)}/events`;
  const endpoint = existingTargetExternalId ? `${baseUrl}/${encodeURIComponent(existingTargetExternalId)}` : baseUrl;
  const res = await fetch(endpoint, {
    method: existingTargetExternalId ? "PATCH" : "POST",
    headers: {
      authorization: `Bearer ${targetAccount.accessToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new Error(`Google upsert Busy event failed (${res.status})`);
  }
  const created = await res.json();
  return {
    targetExternalEventId: created.id,
    payloadPreview: payload
  };
}
async function deleteGoogleBusyEvent(targetAccount, targetExternalEventId) {
  if (!targetAccount.accessToken) return;
  const endpoint = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(targetAccount.calendarId)}/events/${encodeURIComponent(targetExternalEventId)}`;
  const res = await fetch(endpoint, {
    method: "DELETE",
    headers: { authorization: `Bearer ${targetAccount.accessToken}` }
  });
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`Google delete Busy event failed (${res.status})`);
  }
}

// netlify/lib/providers/microsoft.ts
function buildMicrosoftAuthUrl(params) {
  const url = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "Calendars.ReadWrite offline_access User.Read");
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("state", params.state);
  return url.toString();
}
async function exchangeMicrosoftAuthCode(params) {
  const res = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
      scope: "Calendars.ReadWrite offline_access User.Read"
    })
  });
  if (!res.ok) {
    throw new Error(`Microsoft token exchange failed (${res.status})`);
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in
  };
}
async function refreshMicrosoftAccessToken(params) {
  const res = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: "refresh_token",
      scope: "Calendars.ReadWrite offline_access User.Read"
    })
  });
  if (!res.ok) {
    throw new Error(`Microsoft token refresh failed (${res.status})`);
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in
  };
}
async function fetchMicrosoftUserProfile(accessToken) {
  const res = await fetch("https://graph.microsoft.com/v1.0/me", {
    headers: { authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) throw new Error(`Microsoft Graph /me failed (${res.status})`);
  return await res.json();
}
function handleMicrosoftValidationHandshake(req) {
  const url = new URL(req.url);
  const validationToken = url.searchParams.get("validationToken");
  if (!validationToken) return null;
  return new Response(validationToken, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" }
  });
}
function parseMicrosoftWebhookNotifications(body) {
  return (body.value ?? []).map((item) => ({
    subscriptionId: item.subscriptionId ?? "",
    clientState: item.clientState ?? "",
    changeType: item.changeType ?? "updated",
    eventId: item.resourceData?.id
  }));
}
function mapOutlookResponseStatus(raw) {
  switch (raw) {
    case "declined":
      return "declined";
    case "tentativelyAccepted":
      return "tentative";
    case "organizer":
      return "organizer";
    case "notResponded":
    case "none":
      return "needsAction";
    default:
      return "accepted";
  }
}
function outlookEventToCanonical(accountId, raw) {
  const props = raw.singleValueExtendedProperties ?? [];
  const metaProp = props.find((p) => p.id === STEALTH_OUTLOOK_EXT_PROP_ID);
  const managedFlag = props.find((p) => p.id === STEALTH_OUTLOOK_MANAGED_PROP_ID);
  let managed = managedFlag?.value === "true";
  let originAccountId = "";
  let originEventId = "";
  let ruleId = "";
  let fingerprint = "";
  if (metaProp?.value) {
    const parts = metaProp.value.split("|");
    if (parts[0] === "true") {
      managed = true;
      originAccountId = parts[1] ?? "";
      originEventId = parts[2] ?? "";
      ruleId = parts[3] ?? "";
      fingerprint = parts.slice(4).join("|");
    }
  }
  const showAs = raw.showAs === "free" ? "free" : raw.showAs === "tentative" ? "tentative" : raw.showAs === "oof" ? "oof" : "busy";
  return {
    id: `evt_${accountId}_${raw.id}`,
    accountId,
    externalEventId: raw.id,
    title: raw.subject ?? "(No subject)",
    description: raw.bodyPreview ?? "",
    location: raw.location?.displayName ?? "",
    attendees: (raw.attendees ?? []).map((a) => a.emailAddress?.address ?? "").filter(Boolean),
    startIso: raw.start?.dateTime ? new Date(raw.start.dateTime).toISOString() : (/* @__PURE__ */ new Date()).toISOString(),
    endIso: raw.end?.dateTime ? new Date(raw.end.dateTime).toISOString() : (/* @__PURE__ */ new Date()).toISOString(),
    allDay: Boolean(raw.isAllDay),
    showAs,
    visibility: raw.sensitivity === "private" || raw.sensitivity === "confidential" ? raw.sensitivity : "default",
    responseStatus: mapOutlookResponseStatus(raw.responseStatus?.response),
    locked: managed,
    stealthMirrorMeta: managed ? {
      managed: true,
      originAccountId,
      originEventId,
      ruleId,
      fingerprint
    } : void 0,
    updatedAt: raw.lastModifiedDateTime ?? (/* @__PURE__ */ new Date()).toISOString(),
    deleted: Boolean(raw.isCancelled || raw["@removed"])
  };
}
async function createMicrosoftGraphSubscription(params) {
  const expirationDateTime = new Date(Date.now() + 2 * 24 * 36e5).toISOString();
  const res = await fetch("https://graph.microsoft.com/v1.0/subscriptions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.accessToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      changeType: "created,updated,deleted",
      notificationUrl: params.notificationUrl,
      resource: "me/events",
      expirationDateTime,
      clientState: params.clientState
    })
  });
  if (!res.ok) {
    throw new Error(`Microsoft Graph subscription failed (${res.status})`);
  }
  const data = await res.json();
  return {
    subscriptionId: data.id,
    expirationDateTime: data.expirationDateTime
  };
}
async function renewMicrosoftGraphSubscription(params) {
  const expirationDateTime = new Date(Date.now() + 2 * 24 * 36e5).toISOString();
  const res = await fetch(
    `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(params.subscriptionId)}`,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ expirationDateTime })
    }
  );
  if (!res.ok) {
    throw new Error(`Microsoft Graph subscription renewal failed (${res.status})`);
  }
  const data = await res.json();
  return { expirationDateTime: data.expirationDateTime };
}
async function fetchMicrosoftDeltaChanges(params) {
  const expandFilter = encodeURIComponent(
    `id eq '${STEALTH_OUTLOOK_EXT_PROP_ID}' or id eq '${STEALTH_OUTLOOK_MANAGED_PROP_ID}'`
  );
  const startIso = new Date(Date.now() - 24 * 36e5).toISOString();
  const endIso = new Date(Date.now() + 60 * 24 * 36e5).toISOString();
  const url = params.deltaLink ?? `https://graph.microsoft.com/v1.0/me/calendarView/delta?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&$expand=singleValueExtendedProperties($filter=${expandFilter})`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${params.accessToken}` }
  });
  if (!res.ok) {
    throw new Error(`Microsoft Graph delta fetch failed (${res.status})`);
  }
  const data = await res.json();
  return {
    items: data.value ?? [],
    nextDeltaLink: data["@odata.deltaLink"] ?? data["@odata.nextLink"]
  };
}
async function upsertMicrosoftBusyEvent(targetAccount, rule, sourceEvent, existingTargetExternalId) {
  const payload = buildOutlookBusyPayload(sourceEvent, rule);
  if (!targetAccount.accessToken) {
    throw new Error("Outlook account missing accessToken");
  }
  const endpoint = existingTargetExternalId ? `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(existingTargetExternalId)}` : "https://graph.microsoft.com/v1.0/me/events";
  const res = await fetch(endpoint, {
    method: existingTargetExternalId ? "PATCH" : "POST",
    headers: {
      authorization: `Bearer ${targetAccount.accessToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new Error(`Microsoft Graph upsert Busy event failed (${res.status})`);
  }
  const created = await res.json();
  return {
    targetExternalEventId: created.id,
    payloadPreview: payload
  };
}
async function deleteMicrosoftBusyEvent(targetAccount, targetExternalEventId) {
  if (!targetAccount.accessToken) return;
  const endpoint = `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(targetExternalEventId)}`;
  const res = await fetch(endpoint, {
    method: "DELETE",
    headers: { authorization: `Bearer ${targetAccount.accessToken}` }
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Microsoft Graph delete Busy event failed (${res.status})`);
  }
}

// netlify/lib/store.ts
import { getStore } from "@netlify/blobs";
import { del as vercelBlobDel, get as vercelBlobGet, put as vercelBlobPut } from "@vercel/blob";
var MemoryStoreBackend = class {
  map = /* @__PURE__ */ new Map();
  async getJSON(key) {
    if (!this.map.has(key)) return null;
    return structuredClone(this.map.get(key));
  }
  async setJSON(key, value) {
    this.map.set(key, structuredClone(value));
  }
  async deleteKey(key) {
    this.map.delete(key);
  }
};
var VercelBlobStoreBackend = class {
  fallback = new MemoryStoreBackend();
  toPath(key) {
    return `stealthmirror/${key.replace(/^\/+/, "")}.json`;
  }
  async getJSON(key) {
    try {
      const result = await vercelBlobGet(this.toPath(key), {
        access: "private",
        useCache: false
      });
      if (!result || result.statusCode !== 200) {
        return null;
      }
      const raw = await new Response(result.stream).text();
      return JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("not found") || msg.includes("404")) {
        return null;
      }
      console.error("VercelBlobStoreBackend.getJSON error, using fallback:", err);
      return this.fallback.getJSON(key);
    }
  }
  async setJSON(key, value) {
    try {
      await vercelBlobPut(this.toPath(key), JSON.stringify(value), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json"
      });
      await this.fallback.setJSON(key, value);
    } catch (err) {
      console.error("VercelBlobStoreBackend.setJSON error, using fallback:", err);
      await this.fallback.setJSON(key, value);
    }
  }
  async deleteKey(key) {
    try {
      await vercelBlobDel(this.toPath(key));
    } catch (err) {
      console.error("VercelBlobStoreBackend.deleteKey error:", err);
    }
    await this.fallback.deleteKey(key);
  }
};
var NetlifyBlobStoreBackend = class {
  fallback = new MemoryStoreBackend();
  getBlobStore() {
    return getStore({ name: "stealthmirror-state", consistency: "strong" });
  }
  async getJSON(key) {
    try {
      const val = await this.getBlobStore().get(key, { type: "json" });
      return val ?? null;
    } catch {
      return this.fallback.getJSON(key);
    }
  }
  async setJSON(key, value) {
    try {
      await this.getBlobStore().setJSON(key, value);
    } catch {
      await this.fallback.setJSON(key, value);
    }
  }
  async deleteKey(key) {
    try {
      await this.getBlobStore().delete(key);
    } catch {
      await this.fallback.deleteKey(key);
    }
  }
};
function utcTodayAt(hour, minute = 0, dayOffset = 0) {
  const now = /* @__PURE__ */ new Date();
  const dt = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + dayOffset,
      hour,
      minute,
      0,
      0
    )
  );
  return dt.toISOString();
}
var StealthMirrorStore = class {
  constructor(backend) {
    this.backend = backend;
  }
  wsKey(workspaceId) {
    return `ws/${workspaceId}/state`;
  }
  async getWorkspaceState(workspaceId) {
    const state = await this.backend.getJSON(this.wsKey(workspaceId));
    if (state) {
      state.workspace.plan = "free";
    }
    return state;
  }
  async saveWorkspaceState(state) {
    if (state.logs.length > 150) {
      state.logs = state.logs.slice(0, 150);
    }
    await this.backend.setJSON(this.wsKey(state.workspace.id), state);
    await this.registerWorkspaceId(state.workspace.id);
  }
  async registerWorkspaceId(workspaceId) {
    const existing = await this.backend.getJSON("index/workspaces") ?? [];
    if (!existing.includes(workspaceId)) {
      existing.push(workspaceId);
      await this.backend.setJSON("index/workspaces", existing);
    }
  }
  async listWorkspaceIds() {
    return await this.backend.getJSON("index/workspaces") ?? [];
  }
  async saveOAuthState(nonce, record) {
    await this.backend.setJSON(`oauth/${nonce}`, record);
  }
  async consumeOAuthState(nonce) {
    const key = `oauth/${nonce}`;
    const record = await this.backend.getJSON(key);
    if (record) await this.backend.deleteKey(key);
    return record;
  }
  async saveChannelLookup(channelOrSubId, record) {
    await this.backend.setJSON(`channel/${channelOrSubId}`, record);
  }
  async getChannelLookup(channelOrSubId) {
    return this.backend.getJSON(`channel/${channelOrSubId}`);
  }
  async getOrSeedWorkspace(workspaceId) {
    const existing = await this.getWorkspaceState(workspaceId);
    if (existing) return existing;
    if (workspaceId === "demo") {
      const seeded = await this.buildDemoState();
      await this.saveWorkspaceState(seeded);
      return seeded;
    }
    const fresh = {
      workspace: {
        id: workspaceId,
        name: workspaceId === "personal" ? "Personal Workspace" : `Workspace ${workspaceId}`,
        slug: workspaceId,
        plan: "free",
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      },
      accounts: [],
      rules: [],
      events: [],
      mappings: [],
      logs: []
    };
    await this.saveWorkspaceState(fresh);
    return fresh;
  }
  createSyncPort(state) {
    return {
      async getRulesForSource(workspaceId, sourceAccountId) {
        return state.rules.filter(
          (r) => r.workspaceId === workspaceId && r.sourceAccountId === sourceAccountId && r.enabled
        );
      },
      async getAccount(accountId) {
        return state.accounts.find((a) => a.id === accountId) ?? null;
      },
      async getMapping(workspaceId, ruleId, sourceExternalEventId) {
        return state.mappings.find(
          (m) => m.workspaceId === workspaceId && m.ruleId === ruleId && m.sourceExternalEventId === sourceExternalEventId
        ) ?? null;
      },
      async isKnownMirroredTarget(workspaceId, targetAccountId, externalEventId) {
        return state.mappings.some(
          (m) => m.workspaceId === workspaceId && m.targetAccountId === targetAccountId && m.targetExternalEventId === externalEventId
        );
      },
      async saveMapping(mapping) {
        const idx = state.mappings.findIndex((m) => m.id === mapping.id);
        if (idx >= 0) state.mappings[idx] = mapping;
        else state.mappings.push(mapping);
      },
      async deleteMapping(mappingId) {
        state.mappings = state.mappings.filter((m) => m.id !== mappingId);
      },
      async upsertDestinationBusyEvent(targetAccount, rule, sourceEvent, existingTargetExternalId) {
        let targetExternalEventId = existingTargetExternalId;
        let payloadPreview;
        if (targetAccount.mode === "oauth" && targetAccount.accessToken) {
          if (targetAccount.provider === "google") {
            const res = await upsertGoogleBusyEvent(
              targetAccount,
              rule,
              sourceEvent,
              existingTargetExternalId
            );
            targetExternalEventId = res.targetExternalEventId;
            payloadPreview = res.payloadPreview;
          } else {
            const res = await upsertMicrosoftBusyEvent(
              targetAccount,
              rule,
              sourceEvent,
              existingTargetExternalId
            );
            targetExternalEventId = res.targetExternalEventId;
            payloadPreview = res.payloadPreview;
          }
        } else {
          payloadPreview = targetAccount.provider === "google" ? buildGoogleBusyPayload(sourceEvent, rule) : buildOutlookBusyPayload(sourceEvent, rule);
          targetExternalEventId = existingTargetExternalId ?? `sm_${targetAccount.id}_${sourceEvent.externalEventId}`;
        }
        const existingIdx = state.events.findIndex(
          (e) => e.accountId === targetAccount.id && e.externalEventId === targetExternalEventId
        );
        const existingEvt = existingIdx >= 0 ? state.events[existingIdx] : void 0;
        const mirroredEvent = sanitizeEventForMirror(
          sourceEvent,
          rule,
          existingEvt?.id,
          targetExternalEventId
        );
        if (existingIdx >= 0) {
          state.events[existingIdx] = mirroredEvent;
        } else {
          state.events.push(mirroredEvent);
        }
        return {
          targetExternalEventId,
          payloadPreview
        };
      },
      async deleteDestinationBusyEvent(targetAccount, targetExternalEventId) {
        if (targetAccount.mode === "oauth" && targetAccount.accessToken) {
          if (targetAccount.provider === "google") {
            await deleteGoogleBusyEvent(targetAccount, targetExternalEventId);
          } else {
            await deleteMicrosoftBusyEvent(targetAccount, targetExternalEventId);
          }
        }
        state.events = state.events.filter(
          (e) => !(e.accountId === targetAccount.id && e.externalEventId === targetExternalEventId)
        );
      },
      async appendLog(entry) {
        state.logs.unshift(entry);
        if (state.logs.length > 150) {
          state.logs = state.logs.slice(0, 150);
        }
      }
    };
  }
  async resetDemoWorkspace() {
    const seeded = await this.buildDemoState();
    await this.saveWorkspaceState(seeded);
    return seeded;
  }
  async buildDemoState() {
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const accounts = [
      {
        id: "acc_work",
        workspaceId: "demo",
        label: "Acme Work",
        email: "alex@acme.io",
        provider: "google",
        calendarId: "primary",
        calendarName: "Primary Work",
        color: "#0EA5E9",
        mode: "sandbox",
        status: "connected",
        watchChannelId: "chan_demo_work",
        watchExpiresAt: new Date(Date.now() + 6 * 24 * 36e5).toISOString(),
        createdAt: nowIso
      },
      {
        id: "acc_client",
        workspaceId: "demo",
        label: "Client Advisory",
        email: "alex@advisory.co",
        provider: "outlook",
        calendarId: "primary",
        calendarName: "Microsoft 365",
        color: "#0F766E",
        mode: "sandbox",
        status: "connected",
        watchChannelId: "sub_demo_client",
        watchExpiresAt: new Date(Date.now() + 2 * 24 * 36e5).toISOString(),
        createdAt: nowIso
      },
      {
        id: "acc_personal",
        workspaceId: "demo",
        label: "Personal Gmail",
        email: "alex.personal@gmail.com",
        provider: "google",
        calendarId: "primary",
        calendarName: "Personal",
        color: "#10B981",
        mode: "sandbox",
        status: "connected",
        watchChannelId: "chan_demo_personal",
        watchExpiresAt: new Date(Date.now() + 6 * 24 * 36e5).toISOString(),
        createdAt: nowIso
      }
    ];
    const rules = [
      {
        id: "rule_work_client",
        workspaceId: "demo",
        sourceAccountId: "acc_work",
        targetAccountId: "acc_client",
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      },
      {
        id: "rule_work_personal",
        workspaceId: "demo",
        sourceAccountId: "acc_work",
        targetAccountId: "acc_personal",
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      },
      {
        id: "rule_client_work",
        workspaceId: "demo",
        sourceAccountId: "acc_client",
        targetAccountId: "acc_work",
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      },
      {
        id: "rule_personal_work",
        workspaceId: "demo",
        sourceAccountId: "acc_personal",
        targetAccountId: "acc_work",
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      }
    ];
    const seedEvents = [
      {
        id: "evt_seed_1",
        accountId: "acc_work",
        externalEventId: "g_seed_board_prep",
        title: "Q4 Board Deck & Runway Review",
        description: "Confidential doc: https://docs.google.com/secret-board-deck",
        location: "HQ Glass Room 4A",
        attendees: ["cfo@acme.io", "founder@acme.io"],
        startIso: utcTodayAt(9, 30, 0),
        endIso: utcTodayAt(10, 30, 0),
        allDay: false,
        showAs: "busy",
        visibility: "default",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      },
      {
        id: "evt_seed_2",
        accountId: "acc_client",
        externalEventId: "o_seed_arch_review",
        title: "Fintech SOC2 Architecture Deep Dive",
        description: "Teams link: https://teams.microsoft.com/l/meetup-join/xyz",
        location: "Microsoft Teams",
        attendees: ["cto@fintechclient.com"],
        startIso: utcTodayAt(13, 0, 0),
        endIso: utcTodayAt(14, 0, 0),
        allDay: false,
        showAs: "busy",
        visibility: "default",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      },
      {
        id: "evt_seed_3",
        accountId: "acc_personal",
        externalEventId: "g_seed_dentist",
        title: "Dentist Appointment \u2014 Dr. Sarah Chen",
        description: "Bring dental insurance card",
        location: "450 Sutter St Suite 900",
        attendees: [],
        startIso: utcTodayAt(16, 0, 0),
        endIso: utcTodayAt(17, 0, 0),
        allDay: false,
        showAs: "busy",
        visibility: "private",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      },
      {
        id: "evt_seed_4",
        accountId: "acc_work",
        externalEventId: "g_seed_investor",
        title: "Series A Partner Pitch (Sequoia)",
        description: "Private deck & cap table walkthrough",
        location: "Sand Hill Rd / Zoom",
        attendees: ["partner@sequoia.com"],
        startIso: utcTodayAt(11, 0, 1),
        endIso: utcTodayAt(12, 0, 1),
        allDay: false,
        showAs: "busy",
        visibility: "default",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      },
      {
        id: "evt_legacy_reclaim",
        accountId: "acc_work",
        externalEventId: "g_legacy_reclaim_1",
        title: "Decompress / Smart Habit [Reclaim.ai]",
        description: "Auto-scheduled by Reclaim.ai \u2014 click to reschedule your day",
        location: "",
        attendees: [],
        startIso: utcTodayAt(12, 0, 0),
        endIso: utcTodayAt(12, 30, 0),
        allDay: false,
        showAs: "free",
        visibility: "default",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      },
      {
        id: "evt_legacy_syncgene",
        accountId: "acc_personal",
        externalEventId: "g_legacy_syncgene_1",
        title: "Busy (Synced via SyncGene)",
        description: "Synced 24 minutes ago via SyncGene pair #2",
        location: "",
        attendees: [],
        startIso: utcTodayAt(15, 0, 1),
        endIso: utcTodayAt(15, 30, 1),
        allDay: false,
        showAs: "busy",
        visibility: "default",
        responseStatus: "accepted",
        locked: false,
        updatedAt: nowIso
      }
    ];
    const state = {
      workspace: {
        id: "demo",
        name: "StealthMirror Live Workspace",
        slug: "demo",
        plan: "free",
        createdAt: nowIso
      },
      accounts,
      rules,
      events: [...seedEvents],
      mappings: [],
      logs: []
    };
    const engine = new StealthSyncEngine(this.createSyncPort(state));
    for (const evt of seedEvents) {
      if (evt.id.startsWith("evt_seed_")) {
        await engine.processEventChange("demo", evt);
      }
    }
    return state;
  }
};
var sharedStore = null;
function getStoreClient() {
  if (!sharedStore) {
    const useVercelBlob = Boolean(
      typeof process !== "undefined" && (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID)
    );
    sharedStore = new StealthMirrorStore(
      useVercelBlob ? new VercelBlobStoreBackend() : new NetlifyBlobStoreBackend()
    );
  }
  return sharedStore;
}

// netlify/lib/router.ts
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}
function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store"
    }
  });
}
function makeId2(prefix) {
  return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
}
function parseIsoTimestamp(raw) {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}
function computeWorkspaceStats(state) {
  const mirroredEvents = state.events.filter((e) => isStealthManagedEvent(e));
  const legacyClutter = state.events.filter((e) => detectLegacySyncClutter(e) !== null);
  const completedLogs = state.logs.filter(
    (l) => l.action === "created" || l.action === "updated" || l.action === "deleted"
  );
  const avgLatencyMs = completedLogs.length > 0 ? Math.round(
    completedLogs.reduce((acc, item) => acc + item.latencyMs, 0) / completedLogs.length
  ) : 8;
  const loopsBlocked = state.logs.filter((l) => l.action === "skipped_loop").length;
  const pairCount = Math.max(1, Math.floor(state.accounts.length * (state.accounts.length - 1) / 2));
  return {
    accountCount: state.accounts.length,
    activeRuleCount: state.rules.filter((r) => r.enabled).length,
    mirroredBlockCount: mirroredEvents.length,
    legacyClutterCount: legacyClutter.length,
    avgLatencyMs,
    loopsBlocked,
    leaksCount: 0,
    estimatedSyncGeneMonthlyUsd: pairCount * 10
  };
}
function buildPublicWorkspacePayload(state, origin) {
  return {
    workspace: state.workspace,
    accounts: state.accounts.map((a) => ({
      ...a,
      accessToken: void 0,
      refreshToken: void 0
    })),
    rules: state.rules,
    events: state.events,
    mappings: state.mappings,
    logs: state.logs,
    stats: computeWorkspaceStats(state),
    oauth: getOAuthConfigStatus(origin)
  };
}
var createAccountSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  provider: z.enum(["google", "outlook"]),
  label: z.string().min(1).max(60),
  email: z.string().email(),
  calendarName: z.string().min(1).max(60).default("Primary"),
  color: z.string().min(4).max(20).default("#0EA5E9"),
  autoMeshWithExisting: z.boolean().optional().default(true)
});
var createRuleSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  sourceAccountId: z.string().min(1),
  targetAccountId: z.string().min(1),
  busyTitle: z.string().max(24).default("Busy"),
  lockMirrored: z.boolean().default(true),
  skipFreeEvents: z.boolean().default(true),
  skipDeclinedEvents: z.boolean().default(true),
  skipAllDayEvents: z.boolean().default(true)
});
var updateRuleSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  enabled: z.boolean().optional(),
  busyTitle: z.string().max(24).optional(),
  lockMirrored: z.boolean().optional(),
  skipFreeEvents: z.boolean().optional(),
  skipDeclinedEvents: z.boolean().optional(),
  skipAllDayEvents: z.boolean().optional()
});
var createEventSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  accountId: z.string().min(1),
  title: z.string().min(1).max(160),
  description: z.string().max(2e3).default(""),
  location: z.string().max(240).default(""),
  attendees: z.array(z.string()).default([]),
  startIso: z.string().min(1),
  endIso: z.string().min(1),
  allDay: z.boolean().default(false),
  showAs: z.enum(["busy", "free", "tentative", "oof"]).default("busy"),
  responseStatus: z.enum(["accepted", "tentative", "declined", "needsAction", "organizer"]).default("accepted")
});
var updateEventSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  title: z.string().min(1).max(160).optional(),
  description: z.string().max(2e3).optional(),
  location: z.string().max(240).optional(),
  startIso: z.string().min(1).optional(),
  endIso: z.string().min(1).optional(),
  allDay: z.boolean().optional(),
  showAs: z.enum(["busy", "free", "tentative", "oof"]).optional(),
  responseStatus: z.enum(["accepted", "tentative", "declined", "needsAction", "organizer"]).optional()
});
var billingSelectSchema = z.object({
  workspaceId: z.string().min(1).default("demo"),
  plan: z.enum(["free"]).default("free")
});
async function renewExpiringWatches(store) {
  const workspaceIds = await store.listWorkspaceIds();
  let renewed = 0;
  let errors = 0;
  for (const workspaceId of workspaceIds) {
    const state = await store.getWorkspaceState(workspaceId);
    if (!state) continue;
    let changed = false;
    for (const acc of state.accounts) {
      if (acc.mode !== "oauth" || !acc.accessToken || !acc.watchExpiresAt) continue;
      const msRemaining = new Date(acc.watchExpiresAt).getTime() - Date.now();
      if (msRemaining > 24 * 36e5) continue;
      try {
        if (acc.provider === "google") {
          const clientId = getEnv("GOOGLE_CLIENT_ID");
          const clientSecret = getEnv("GOOGLE_CLIENT_SECRET");
          if (acc.refreshToken && clientId && clientSecret) {
            const refreshed = await refreshGoogleAccessToken({
              refreshToken: acc.refreshToken,
              clientId,
              clientSecret
            });
            acc.accessToken = refreshed.accessToken;
          }
          const appUrl = getEnv("APP_URL");
          if (appUrl) {
            const newChannelId = makeId2("gchan");
            const watchRes = await watchGoogleCalendar({
              accessToken: acc.accessToken,
              calendarId: acc.calendarId,
              channelId: newChannelId,
              webhookUrl: `${appUrl}/api/webhooks/google`,
              token: `${workspaceId}:${acc.id}`
            });
            acc.watchChannelId = newChannelId;
            acc.watchResourceId = watchRes.resourceId;
            acc.watchExpiresAt = watchRes.expirationIso;
            await store.saveChannelLookup(newChannelId, {
              workspaceId,
              accountId: acc.id
            });
            changed = true;
            renewed += 1;
          }
        } else if (acc.provider === "outlook" && acc.watchChannelId) {
          const clientId = getEnv("MICROSOFT_CLIENT_ID");
          const clientSecret = getEnv("MICROSOFT_CLIENT_SECRET");
          if (acc.refreshToken && clientId && clientSecret) {
            const refreshed = await refreshMicrosoftAccessToken({
              refreshToken: acc.refreshToken,
              clientId,
              clientSecret
            });
            acc.accessToken = refreshed.accessToken;
            if (refreshed.refreshToken) acc.refreshToken = refreshed.refreshToken;
          }
          const renewedSub = await renewMicrosoftGraphSubscription({
            accessToken: acc.accessToken,
            subscriptionId: acc.watchChannelId
          });
          acc.watchExpiresAt = renewedSub.expirationDateTime;
          changed = true;
          renewed += 1;
        }
      } catch {
        errors += 1;
      }
    }
    if (changed) {
      await store.saveWorkspaceState(state);
    }
  }
  return { renewed, errors, checkedWorkspaces: workspaceIds.length };
}
function resolveTrustedOrigin(reqUrl) {
  const configured = getEnv("APP_URL") || getEnv("URL");
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
    }
  }
  const host = reqUrl.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".vercel.app") || host.endsWith(".netlify.app")) {
    return reqUrl.origin;
  }
  return reqUrl.origin;
}
function resolveSafeCallbackOrigin(storedOrigin, fallbackOrigin) {
  try {
    const parsed = new URL(storedOrigin);
    if (parsed.origin === fallbackOrigin) return parsed.origin;
    if (parsed.protocol === "https:" && (parsed.hostname.endsWith(".vercel.app") || parsed.hostname.endsWith(".netlify.app")) || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return parsed.origin;
    }
  } catch {
  }
  return fallbackOrigin;
}
async function handleApiRequest(req, providedStore) {
  const store = providedStore ?? getStoreClient();
  const url = new URL(req.url);
  const rewrittenPath = url.searchParams.get("__path")?.trim();
  const path = rewrittenPath ? rewrittenPath.startsWith("/api/") ? rewrittenPath : rewrittenPath.startsWith("/") ? `/api${rewrittenPath}` : `/api/${rewrittenPath}` : url.pathname;
  const method = req.method.toUpperCase();
  const origin = resolveTrustedOrigin(url);
  if (method === "GET" && path === "/api/health") {
    return json({
      ok: true,
      service: "stealthmirror",
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      oauth: getOAuthConfigStatus(origin)
    });
  }
  if (method === "GET" && path === "/api/workspace") {
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || "demo";
    const state = await store.getOrSeedWorkspace(workspaceId);
    return json(buildPublicWorkspacePayload(state, origin));
  }
  if (method === "POST" && path === "/api/workspace/reset") {
    const body = await req.json().catch(() => ({}));
    const workspaceId = body.workspaceId?.trim() || "demo";
    if (workspaceId === "demo") {
      const fresh = await store.resetDemoWorkspace();
      return json(buildPublicWorkspacePayload(fresh, origin));
    }
    const freshStore = await store.getOrSeedWorkspace(workspaceId);
    return json(buildPublicWorkspacePayload(freshStore, origin));
  }
  if (method === "POST" && path === "/api/workspaces") {
    const body = await req.json().catch(() => ({}));
    const slug = (body.slug || body.name || `ws-${crypto.randomUUID().slice(0, 6)}`).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || `ws-${crypto.randomUUID().slice(0, 6)}`;
    const state = await store.getOrSeedWorkspace(slug);
    if (body.name?.trim()) {
      state.workspace.name = body.name.trim();
      await store.saveWorkspaceState(state);
    }
    return json(buildPublicWorkspacePayload(state, origin), 201);
  }
  if (method === "POST" && path === "/api/accounts") {
    const rawBody = await req.json().catch(() => null);
    const parsed = createAccountSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid account payload", details: parsed.error.flatten() }, 400);
    }
    const input = parsed.data;
    const state = await store.getOrSeedWorkspace(input.workspaceId);
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const account = {
      id: makeId2("acc"),
      workspaceId: state.workspace.id,
      label: input.label.trim(),
      email: input.email.trim(),
      provider: input.provider,
      calendarId: "primary",
      calendarName: input.calendarName.trim(),
      color: input.color,
      mode: "sandbox",
      status: "connected",
      watchChannelId: makeId2(input.provider === "google" ? "gchan" : "msub"),
      watchExpiresAt: new Date(
        Date.now() + (input.provider === "google" ? 6 : 2) * 24 * 36e5
      ).toISOString(),
      createdAt: nowIso
    };
    const existingAccounts = [...state.accounts];
    state.accounts.push(account);
    if (input.autoMeshWithExisting && existingAccounts.length > 0) {
      const primary = existingAccounts[0];
      const forward = {
        id: makeId2("rule"),
        workspaceId: state.workspace.id,
        sourceAccountId: primary.id,
        targetAccountId: account.id,
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      };
      const reverse = {
        id: makeId2("rule"),
        workspaceId: state.workspace.id,
        sourceAccountId: account.id,
        targetAccountId: primary.id,
        enabled: true,
        busyTitle: "Busy",
        lockMirrored: true,
        skipFreeEvents: true,
        skipDeclinedEvents: true,
        skipAllDayEvents: true,
        createdAt: nowIso
      };
      state.rules.push(forward, reverse);
      const engine = new StealthSyncEngine(store.createSyncPort(state));
      const primaryEvents = state.events.filter(
        (e) => e.accountId === primary.id && !isStealthManagedEvent(e)
      );
      for (const evt of primaryEvents) {
        await engine.processEventChange(state.workspace.id, evt);
      }
    }
    await store.saveWorkspaceState(state);
    return json({ account, workspace: buildPublicWorkspacePayload(state, origin) }, 201);
  }
  const accountDeleteMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
  if (method === "DELETE" && accountDeleteMatch) {
    const accountId = decodeURIComponent(accountDeleteMatch[1]);
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || "demo";
    const state = await store.getOrSeedWorkspace(workspaceId);
    state.accounts = state.accounts.filter((a) => a.id !== accountId);
    state.rules = state.rules.filter(
      (r) => r.sourceAccountId !== accountId && r.targetAccountId !== accountId
    );
    state.events = state.events.filter(
      (e) => e.accountId !== accountId && e.stealthMirrorMeta?.originAccountId !== accountId
    );
    state.mappings = state.mappings.filter(
      (m) => m.sourceAccountId !== accountId && m.targetAccountId !== accountId
    );
    await store.saveWorkspaceState(state);
    return json(buildPublicWorkspacePayload(state, origin));
  }
  if (method === "POST" && path === "/api/rules") {
    const rawBody = await req.json().catch(() => null);
    const parsed = createRuleSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid rule payload", details: parsed.error.flatten() }, 400);
    }
    const input = parsed.data;
    if (input.sourceAccountId === input.targetAccountId) {
      return json({ error: "Source and target accounts must differ" }, 400);
    }
    const state = await store.getOrSeedWorkspace(input.workspaceId);
    const hasSource = state.accounts.some((a) => a.id === input.sourceAccountId);
    const hasTarget = state.accounts.some((a) => a.id === input.targetAccountId);
    if (!hasSource || !hasTarget) {
      return json({ error: "Source or target calendar account not found" }, 404);
    }
    const existing = state.rules.find(
      (r) => r.sourceAccountId === input.sourceAccountId && r.targetAccountId === input.targetAccountId
    );
    if (existing) {
      existing.enabled = true;
      existing.busyTitle = resolveSafeBusyTitle(input.busyTitle);
      existing.lockMirrored = input.lockMirrored;
      existing.skipFreeEvents = input.skipFreeEvents;
      existing.skipDeclinedEvents = input.skipDeclinedEvents;
      existing.skipAllDayEvents = input.skipAllDayEvents;
    } else {
      state.rules.push({
        id: makeId2("rule"),
        workspaceId: state.workspace.id,
        sourceAccountId: input.sourceAccountId,
        targetAccountId: input.targetAccountId,
        enabled: true,
        busyTitle: resolveSafeBusyTitle(input.busyTitle),
        lockMirrored: input.lockMirrored,
        skipFreeEvents: input.skipFreeEvents,
        skipDeclinedEvents: input.skipDeclinedEvents,
        skipAllDayEvents: input.skipAllDayEvents,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    const sourceEvents = state.events.filter(
      (e) => e.accountId === input.sourceAccountId && !isStealthManagedEvent(e)
    );
    for (const evt of sourceEvents) {
      await engine.processEventChange(state.workspace.id, evt);
    }
    await store.saveWorkspaceState(state);
    return json(buildPublicWorkspacePayload(state, origin), 201);
  }
  const rulePatchMatch = path.match(/^\/api\/rules\/([^/]+)$/);
  if (method === "PATCH" && rulePatchMatch) {
    const ruleId = decodeURIComponent(rulePatchMatch[1]);
    const rawBody = await req.json().catch(() => null);
    const parsed = updateRuleSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid rule update", details: parsed.error.flatten() }, 400);
    }
    const input = parsed.data;
    const state = await store.getOrSeedWorkspace(input.workspaceId);
    const rule = state.rules.find((r) => r.id === ruleId);
    if (!rule) return json({ error: "Rule not found" }, 404);
    if (input.enabled !== void 0) rule.enabled = input.enabled;
    if (input.busyTitle !== void 0) {
      rule.busyTitle = resolveSafeBusyTitle(input.busyTitle);
    }
    if (input.lockMirrored !== void 0) rule.lockMirrored = input.lockMirrored;
    if (input.skipFreeEvents !== void 0) rule.skipFreeEvents = input.skipFreeEvents;
    if (input.skipDeclinedEvents !== void 0) {
      rule.skipDeclinedEvents = input.skipDeclinedEvents;
    }
    if (input.skipAllDayEvents !== void 0) {
      rule.skipAllDayEvents = input.skipAllDayEvents;
    }
    if (rule.enabled) {
      const engine = new StealthSyncEngine(store.createSyncPort(state));
      const sourceEvents = state.events.filter(
        (e) => e.accountId === rule.sourceAccountId && !isStealthManagedEvent(e)
      );
      for (const evt of sourceEvents) {
        await engine.processEventChange(state.workspace.id, evt);
      }
    }
    await store.saveWorkspaceState(state);
    return json(buildPublicWorkspacePayload(state, origin));
  }
  if (method === "DELETE" && rulePatchMatch) {
    const ruleId = decodeURIComponent(rulePatchMatch[1]);
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || "demo";
    const state = await store.getOrSeedWorkspace(workspaceId);
    const port = store.createSyncPort(state);
    const ruleMappings = state.mappings.filter((m) => m.ruleId === ruleId);
    for (const mapping of ruleMappings) {
      const targetAcc = state.accounts.find((a) => a.id === mapping.targetAccountId);
      if (targetAcc) {
        await port.deleteDestinationBusyEvent(targetAcc, mapping.targetExternalEventId);
      }
      await port.deleteMapping(mapping.id);
    }
    state.events = state.events.filter((e) => e.stealthMirrorMeta?.ruleId !== ruleId);
    state.rules = state.rules.filter((r) => r.id !== ruleId);
    await store.saveWorkspaceState(state);
    return json(buildPublicWorkspacePayload(state, origin));
  }
  if (method === "POST" && path === "/api/events") {
    const rawBody = await req.json().catch(() => null);
    const parsed = createEventSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid event payload", details: parsed.error.flatten() }, 400);
    }
    const input = parsed.data;
    const startIso = parseIsoTimestamp(input.startIso);
    const endIso = parseIsoTimestamp(input.endIso);
    if (!startIso || !endIso || Date.parse(endIso) <= Date.parse(startIso)) {
      return json({ error: "Invalid event start/end time range" }, 400);
    }
    const state = await store.getOrSeedWorkspace(input.workspaceId);
    const account = state.accounts.find((a) => a.id === input.accountId);
    if (!account) return json({ error: "Calendar account not found" }, 404);
    const extId = makeId2(account.provider === "google" ? "g_evt" : "o_evt");
    const event = {
      id: makeId2("evt"),
      accountId: account.id,
      externalEventId: extId,
      title: input.title,
      description: input.description,
      location: input.location,
      attendees: input.attendees,
      startIso,
      endIso,
      allDay: input.allDay,
      showAs: input.showAs,
      visibility: "default",
      responseStatus: input.responseStatus,
      locked: false,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    state.events.push(event);
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    const syncSummary = await engine.processEventChange(state.workspace.id, event);
    await store.saveWorkspaceState(state);
    return json(
      {
        event,
        syncSummary,
        workspace: buildPublicWorkspacePayload(state, origin)
      },
      201
    );
  }
  const eventMatch = path.match(/^\/api\/events\/([^/]+)$/);
  if (method === "PATCH" && eventMatch) {
    const eventId = decodeURIComponent(eventMatch[1]);
    const rawBody = await req.json().catch(() => null);
    const parsed = updateEventSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid event update", details: parsed.error.flatten() }, 400);
    }
    const input = parsed.data;
    const state = await store.getOrSeedWorkspace(input.workspaceId);
    const existing = state.events.find((e) => e.id === eventId);
    if (!existing) return json({ error: "Event not found" }, 404);
    if (isStealthManagedEvent(existing) || existing.locked) {
      return json(
        {
          code: "LOCKED_MIRROR_BLOCK",
          error: "This Busy block is locked by StealthMirror. Edit or reschedule the origin event on the source calendar instead."
        },
        403
      );
    }
    const nextStartIso = input.startIso !== void 0 ? parseIsoTimestamp(input.startIso) : existing.startIso;
    const nextEndIso = input.endIso !== void 0 ? parseIsoTimestamp(input.endIso) : existing.endIso;
    if (!nextStartIso || !nextEndIso || Date.parse(nextEndIso) <= Date.parse(nextStartIso)) {
      return json({ error: "Invalid event start/end time range" }, 400);
    }
    if (input.title !== void 0) existing.title = input.title;
    if (input.description !== void 0) existing.description = input.description;
    if (input.location !== void 0) existing.location = input.location;
    existing.startIso = nextStartIso;
    existing.endIso = nextEndIso;
    if (input.allDay !== void 0) existing.allDay = input.allDay;
    if (input.showAs !== void 0) existing.showAs = input.showAs;
    if (input.responseStatus !== void 0) {
      existing.responseStatus = input.responseStatus;
    }
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    const syncSummary = await engine.processEventChange(state.workspace.id, existing);
    await store.saveWorkspaceState(state);
    return json({
      event: existing,
      syncSummary,
      workspace: buildPublicWorkspacePayload(state, origin)
    });
  }
  if (method === "DELETE" && eventMatch) {
    const eventId = decodeURIComponent(eventMatch[1]);
    const workspaceId = url.searchParams.get("workspaceId")?.trim() || "demo";
    const state = await store.getOrSeedWorkspace(workspaceId);
    const existing = state.events.find((e) => e.id === eventId);
    if (!existing) return json({ error: "Event not found" }, 404);
    if (isStealthManagedEvent(existing) || existing.locked) {
      return json(
        {
          code: "LOCKED_MIRROR_BLOCK",
          error: "Cannot directly delete a locked Busy mirror block. Delete the origin meeting to remove all mirrors automatically."
        },
        403
      );
    }
    existing.deleted = true;
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    const syncSummary = await engine.processEventChange(state.workspace.id, existing);
    state.events = state.events.filter((e) => e.id !== eventId);
    await store.saveWorkspaceState(state);
    return json({
      syncSummary,
      workspace: buildPublicWorkspacePayload(state, origin)
    });
  }
  if (method === "POST" && path === "/api/events/test-loop-guard") {
    const body = await req.json().catch(() => ({}));
    const state = await store.getOrSeedWorkspace(body.workspaceId || "demo");
    const mirrored = state.events.find((e) => e.id === body.eventId) ?? state.events.find((e) => isStealthManagedEvent(e));
    if (!mirrored) return json({ error: "No mirrored event found to test" }, 404);
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    const syncSummary = await engine.processEventChange(state.workspace.id, mirrored);
    await store.saveWorkspaceState(state);
    return json({
      syncSummary,
      workspace: buildPublicWorkspacePayload(state, origin)
    });
  }
  if (method === "POST" && path === "/api/legacy-cleanup") {
    const body = await req.json().catch(() => ({}));
    const state = await store.getOrSeedWorkspace(body.workspaceId || "demo");
    const toRemove = state.events.filter((e) => detectLegacySyncClutter(e) !== null);
    const removeIds = new Set(toRemove.map((e) => e.id));
    const removeOriginKeys = new Set(
      toRemove.map((e) => `${e.accountId}::${e.externalEventId}`)
    );
    state.events = state.events.filter(
      (e) => !removeIds.has(e.id) && !(e.stealthMirrorMeta && removeOriginKeys.has(
        `${e.stealthMirrorMeta.originAccountId}::${e.stealthMirrorMeta.originEventId}`
      ))
    );
    state.mappings = state.mappings.filter(
      (m) => !removeOriginKeys.has(`${m.sourceAccountId}::${m.sourceExternalEventId}`)
    );
    if (toRemove.length > 0) {
      state.logs.unshift({
        id: makeId2("log"),
        workspaceId: state.workspace.id,
        sourceAccountId: toRemove[0].accountId,
        sourceEventId: toRemove.map((e) => e.externalEventId).join(","),
        action: "deleted",
        reason: `Purged ${toRemove.length} legacy Reclaim/SyncGene clutter block(s)`,
        latencyMs: 3,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    await store.saveWorkspaceState(state);
    return json({
      removedCount: toRemove.length,
      removedTitles: toRemove.map((e) => e.title),
      workspace: buildPublicWorkspacePayload(state, origin)
    });
  }
  if (method === "POST" && path === "/api/billing/select") {
    const rawBody = await req.json().catch(() => null);
    const parsed = billingSelectSchema.safeParse(rawBody);
    if (!parsed.success) {
      return json({ error: "Invalid billing plan" }, 400);
    }
    const state = await store.getOrSeedWorkspace(parsed.data.workspaceId);
    state.workspace.plan = parsed.data.plan;
    await store.saveWorkspaceState(state);
    return json(buildPublicWorkspacePayload(state, origin));
  }
  if (method === "GET" && path === "/api/oauth/google/start") {
    const clientId = getEnv("GOOGLE_CLIENT_ID");
    if (!clientId) {
      return json(
        {
          error: "Google OAuth not configured yet",
          requiredEnv: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "APP_URL"],
          callbackUrl: `${origin}/api/oauth/google/callback`
        },
        400
      );
    }
    const workspaceId = url.searchParams.get("workspaceId") || "demo";
    const label = url.searchParams.get("label") || "Google Calendar";
    const nonce = crypto.randomUUID();
    await store.saveOAuthState(nonce, {
      workspaceId,
      provider: "google",
      label,
      origin,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const authUrl = buildGoogleAuthUrl({
      clientId,
      redirectUri: `${origin}/api/oauth/google/callback`,
      state: nonce
    });
    return redirect(authUrl);
  }
  if (method === "GET" && path === "/api/oauth/google/callback") {
    const code = url.searchParams.get("code");
    const nonce = url.searchParams.get("state");
    if (!code || !nonce) return json({ error: "Missing OAuth code or state" }, 400);
    const oauthState = await store.consumeOAuthState(nonce);
    if (!oauthState) return json({ error: "Invalid or expired OAuth state" }, 400);
    const clientId = getEnv("GOOGLE_CLIENT_ID");
    const clientSecret = getEnv("GOOGLE_CLIENT_SECRET");
    if (!clientId || !clientSecret) {
      return json({ error: "Google OAuth credentials missing" }, 500);
    }
    const tokenRes = await exchangeGoogleAuthCode({
      code,
      clientId,
      clientSecret,
      redirectUri: `${oauthState.origin}/api/oauth/google/callback`
    });
    const profile = await fetchGoogleUserProfile(tokenRes.accessToken);
    const state = await store.getOrSeedWorkspace(oauthState.workspaceId);
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const channelId = makeId2("gchan");
    const account = {
      id: makeId2("acc"),
      workspaceId: state.workspace.id,
      label: oauthState.label || profile.name || "Google Calendar",
      email: profile.email,
      provider: "google",
      calendarId: "primary",
      calendarName: profile.email,
      color: "#0EA5E9",
      mode: "oauth",
      status: "connected",
      accessToken: tokenRes.accessToken,
      refreshToken: tokenRes.refreshToken,
      tokenExpiresAt: new Date(Date.now() + tokenRes.expiresIn * 1e3).toISOString(),
      watchChannelId: channelId,
      createdAt: nowIso
    };
    try {
      const watchRes = await watchGoogleCalendar({
        accessToken: tokenRes.accessToken,
        calendarId: "primary",
        channelId,
        webhookUrl: `${oauthState.origin}/api/webhooks/google`,
        token: `${state.workspace.id}:${account.id}`
      });
      account.watchResourceId = watchRes.resourceId;
      account.watchExpiresAt = watchRes.expirationIso;
      await store.saveChannelLookup(channelId, {
        workspaceId: state.workspace.id,
        accountId: account.id
      });
      const initialSync = await fetchGoogleIncrementalChanges({
        accessToken: tokenRes.accessToken,
        calendarId: "primary"
      });
      account.syncToken = initialSync.nextSyncToken;
    } catch {
    }
    state.accounts.push(account);
    await store.saveWorkspaceState(state);
    return redirect(`${resolveSafeCallbackOrigin(oauthState.origin, origin)}/?workspace=${encodeURIComponent(state.workspace.id)}&connected=google`);
  }
  if (method === "GET" && path === "/api/oauth/microsoft/start") {
    const clientId = getEnv("MICROSOFT_CLIENT_ID");
    if (!clientId) {
      return json(
        {
          error: "Microsoft OAuth not configured yet",
          requiredEnv: ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "APP_URL"],
          callbackUrl: `${origin}/api/oauth/microsoft/callback`
        },
        400
      );
    }
    const workspaceId = url.searchParams.get("workspaceId") || "demo";
    const label = url.searchParams.get("label") || "Outlook 365";
    const nonce = crypto.randomUUID();
    await store.saveOAuthState(nonce, {
      workspaceId,
      provider: "outlook",
      label,
      origin,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const authUrl = buildMicrosoftAuthUrl({
      clientId,
      redirectUri: `${origin}/api/oauth/microsoft/callback`,
      state: nonce
    });
    return redirect(authUrl);
  }
  if (method === "GET" && path === "/api/oauth/microsoft/callback") {
    const code = url.searchParams.get("code");
    const nonce = url.searchParams.get("state");
    if (!code || !nonce) return json({ error: "Missing OAuth code or state" }, 400);
    const oauthState = await store.consumeOAuthState(nonce);
    if (!oauthState) return json({ error: "Invalid or expired OAuth state" }, 400);
    const clientId = getEnv("MICROSOFT_CLIENT_ID");
    const clientSecret = getEnv("MICROSOFT_CLIENT_SECRET");
    if (!clientId || !clientSecret) {
      return json({ error: "Microsoft OAuth credentials missing" }, 500);
    }
    const tokenRes = await exchangeMicrosoftAuthCode({
      code,
      clientId,
      clientSecret,
      redirectUri: `${oauthState.origin}/api/oauth/microsoft/callback`
    });
    const profile = await fetchMicrosoftUserProfile(tokenRes.accessToken);
    const state = await store.getOrSeedWorkspace(oauthState.workspaceId);
    const email = profile.mail || profile.userPrincipalName;
    const account = {
      id: makeId2("acc"),
      workspaceId: state.workspace.id,
      label: oauthState.label || profile.displayName || "Outlook Calendar",
      email,
      provider: "outlook",
      calendarId: "primary",
      calendarName: "Calendar",
      color: "#0F766E",
      mode: "oauth",
      status: "connected",
      accessToken: tokenRes.accessToken,
      refreshToken: tokenRes.refreshToken,
      tokenExpiresAt: new Date(Date.now() + tokenRes.expiresIn * 1e3).toISOString(),
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    try {
      const sub = await createMicrosoftGraphSubscription({
        accessToken: tokenRes.accessToken,
        notificationUrl: `${oauthState.origin}/api/webhooks/microsoft`,
        clientState: `${state.workspace.id}:${account.id}`
      });
      account.watchChannelId = sub.subscriptionId;
      account.watchExpiresAt = sub.expirationDateTime;
      await store.saveChannelLookup(sub.subscriptionId, {
        workspaceId: state.workspace.id,
        accountId: account.id
      });
      const delta = await fetchMicrosoftDeltaChanges({
        accessToken: tokenRes.accessToken
      });
      account.deltaLink = delta.nextDeltaLink;
    } catch {
    }
    state.accounts.push(account);
    await store.saveWorkspaceState(state);
    return redirect(`${resolveSafeCallbackOrigin(oauthState.origin, origin)}/?workspace=${encodeURIComponent(state.workspace.id)}&connected=outlook`);
  }
  if (method === "POST" && path === "/api/webhooks/google") {
    const headers = parseGoogleWebhookHeaders(req.headers);
    if (!headers.channelId) {
      return json({ ok: true, ignored: "missing_channel_id" });
    }
    if (headers.resourceState === "sync") {
      return json({ ok: true, handshake: "sync_confirmed" });
    }
    const lookup = await store.getChannelLookup(headers.channelId);
    if (!lookup) {
      return json({ ok: true, ignored: "unknown_channel" });
    }
    const state = await store.getWorkspaceState(lookup.workspaceId);
    const account = state?.accounts.find((a) => a.id === lookup.accountId);
    if (!state || !account || !account.accessToken) {
      return json({ ok: true, ignored: "account_unavailable" });
    }
    let delta = await fetchGoogleIncrementalChanges({
      accessToken: account.accessToken,
      calendarId: account.calendarId,
      syncToken: account.syncToken
    });
    if (delta.syncResetRequired) {
      delta = await fetchGoogleIncrementalChanges({
        accessToken: account.accessToken,
        calendarId: account.calendarId
      });
    }
    if (delta.nextSyncToken) {
      account.syncToken = delta.nextSyncToken;
    }
    const engine = new StealthSyncEngine(store.createSyncPort(state));
    let processed = 0;
    for (const rawItem of delta.items) {
      const canonical = googleEventToCanonical(account.id, rawItem);
      await engine.processEventChange(state.workspace.id, canonical);
      processed += 1;
    }
    await store.saveWorkspaceState(state);
    return json({ ok: true, processed });
  }
  if (path === "/api/webhooks/microsoft") {
    const handshake = handleMicrosoftValidationHandshake(req);
    if (handshake) return handshake;
    if (method === "POST") {
      const body = await req.json().catch(() => ({}));
      const notifications = parseMicrosoftWebhookNotifications(body);
      let processed = 0;
      for (const note of notifications) {
        const lookup = (note.subscriptionId ? await store.getChannelLookup(note.subscriptionId) : null) ?? (() => {
          const [workspaceId, accountId] = note.clientState.split(":");
          return workspaceId && accountId ? { workspaceId, accountId } : null;
        })();
        if (!lookup) continue;
        const state = await store.getWorkspaceState(lookup.workspaceId);
        const account = state?.accounts.find((a) => a.id === lookup.accountId);
        if (!state || !account || !account.accessToken) continue;
        const delta = await fetchMicrosoftDeltaChanges({
          accessToken: account.accessToken,
          deltaLink: account.deltaLink
        });
        if (delta.nextDeltaLink) {
          account.deltaLink = delta.nextDeltaLink;
        }
        const engine = new StealthSyncEngine(store.createSyncPort(state));
        for (const rawItem of delta.items) {
          const canonical = outlookEventToCanonical(account.id, rawItem);
          await engine.processEventChange(state.workspace.id, canonical);
          processed += 1;
        }
        await store.saveWorkspaceState(state);
      }
      return json({ ok: true, processed }, 202);
    }
  }
  if (method === "POST" && path === "/api/cron/renew-watches") {
    const result = await renewExpiringWatches(store);
    return json(result);
  }
  return json({ error: `Route not found: ${method} ${path}` }, 404);
}

// api/index.ts
async function dispatch(req) {
  try {
    const url = new URL(req.url, "http://localhost");
    const rewrittenPath = url.searchParams.get("__path");
    let targetReq = req;
    if (rewrittenPath) {
      url.pathname = rewrittenPath.startsWith("/") ? rewrittenPath : `/${rewrittenPath}`;
      url.searchParams.delete("__path");
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== null;
      targetReq = new Request(url.toString(), {
        method: req.method,
        headers: req.headers,
        body: hasBody ? await req.arrayBuffer() : void 0
      });
    }
    return await handleApiRequest(targetReq);
  } catch (err) {
    console.error("Unhandled API error in StealthMirror function:", err);
    return Response.json(
      { error: "Internal server error" },
      { status: 500, headers: { "cache-control": "no-store" } }
    );
  }
}
async function GET(req) {
  return dispatch(req);
}
async function POST(req) {
  return dispatch(req);
}
async function PUT(req) {
  return dispatch(req);
}
async function PATCH(req) {
  return dispatch(req);
}
async function DELETE(req) {
  return dispatch(req);
}
export {
  DELETE,
  GET,
  PATCH,
  POST,
  PUT
};
