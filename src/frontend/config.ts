// Frontend runtime configuration shared by dashboard polling hooks and the
// default API endpoint resolution.
// Keeping these values at the frontend boundary prevents feature-local hooks
// from drifting to different polling cadences for the same server state, and
// keeps the default baseUrl decision in one place (consumed by both
// context/store.tsx DEFAULT_CONFIG and WorkflowDashboard's default prop).

import { LOCAL_AREA_NETWORK_HOST_NAME, LOCAL_AREA_NETWORK_DATABASE_PORT } from '../config';

// Fallback dashboard-service URL used when the page is NOT served from the
// loopback domain — the LAN deployment address of the dashboard service.
// Plain http: neither the TypeScript underload service nor the Rust
// `typecrate-services` listener serves TLS by itself. Port 9000 is the
// Rust-native gateway default, which is now also hosted by
// `typecrate-services`, so the LAN address is reachable from another device.
// On an HTTPS page the browser blocks this address as mixed content (and warns
// about it first); point the page at an HTTPS endpoint -- a TLS proxy/tunnel in
// front of the gateway, or a future TLS listener -- with `?baseUrl=` below.
const LAN_BASE_URL = `http://${LOCAL_AREA_NETWORK_HOST_NAME}:${LOCAL_AREA_NETWORK_DATABASE_PORT}/v1/comfy`;

// Loopback dashboard-service URL used when the page IS served from localhost:
// a developer opening the dashboard via http://localhost:<port> expects API
// calls to stay on the same loopback domain instead of crossing to the LAN IP.
// Plain http here too — same plain-http backend as the LAN URL above.
const LOCALHOST_BASE_URL = `http://localhost:${LOCAL_AREA_NETWORK_DATABASE_PORT}/v1/comfy`;

// Resolve the default dashboard-service base URL from the page's host domain.
// When the host domain is "localhost" the localhost domain is used instead of
// the LAN IP address — every other host (LAN IP, custom domain, or a
// non-browser test/SSR import where window is absent) keeps the LAN default.
// `hostname` is injectable so tests can pin the branch deterministically
// (jsdom's window.location is not reassignable).
export const resolveDefaultBaseUrl = (hostname?: string): string => {
    const host = hostname ?? (typeof window === 'undefined' ? '' : window.location.hostname);
    return host === 'localhost' ? LOCALHOST_BASE_URL : LAN_BASE_URL;
};

// Runtime override: `?baseUrl=https://api.example/v1/comfy` (or any absolute
// http/https URL) pins the dashboard service for this load. This is the escape
// hatch for an HTTPS-hosted page: browsers block -- and warn about -- an HTTPS
// page fetching the default plain-http LAN address (mixed content), so an
// operator serving the API over TLS (its own listener, a reverse proxy or a
// tunnel) points the page at that address without rebuilding the bundle.
// A link can therefore point the page at another API host, so only open
// dashboard links you trust. Invalid values are ignored, so a crafted link
// cannot select a non-http(s) scheme or an unparsable target; the dashboard
// itself has no stored credential to leak.
export const BASE_URL_PARAM = 'baseUrl';

// Scheme + non-empty host only. Trailing slashes are trimmed because every
// request builder appends `/workflows`, `/{id}` or `/cloud` directly.
const normalizeBaseUrl = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) {
        return null;
    }
    return parsed.toString().replace(/\/+$/, '');
};

// The `?baseUrl=` override, or null when absent/invalid. `search` is
// injectable so tests do not depend on the jsdom address bar.
export const resolveBaseUrlOverride = (search?: string): string | null => {
    const source = search ?? (typeof window === 'undefined' ? '' : window.location.search);
    const raw = new URLSearchParams(source).get(BASE_URL_PARAM);
    return raw === null ? null : normalizeBaseUrl(raw);
};

// The base URL the dashboard actually dials: the explicit override, else the
// host-aware default above.
export const resolveBaseUrl = (hostname?: string, search?: string): string =>
    resolveBaseUrlOverride(search) ?? resolveDefaultBaseUrl(hostname);

// Browser mixed-content rule: an HTTPS page can fetch HTTP only from loopback
// (potentially trustworthy). A plain-http LAN address is blocked (and, until
// the browser blocks it, warned about in the console exactly as the operator
// sees it). Used to turn the bare "Failed to fetch" into an actionable message.
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

export const isMixedContentBlocked = (baseUrl: string, pageProtocol: string): boolean => {
    if (pageProtocol !== 'https:') return false;
    try {
        const parsed = new URL(baseUrl);
        return parsed.protocol === 'http:' && !LOOPBACK_HOSTNAMES.has(parsed.hostname);
    } catch {
        return false;
    }
};

// The page's own protocol, SSR-safe (a non-browser import is never a
// mixed-content situation).
export const getPageProtocol = (): string =>
    typeof window === 'undefined' ? 'http:' : window.location.protocol;

// The pod registry response contains the available GPUs and each pod's
// server-managed in-flight prompt count, so this controls GPU/process-list
// refreshes through GET /v1/comfy/cloud.
export const GPU_LIST_POLL_INTERVAL_MS = 3_000;

// Generation summaries contain the current processing status shown in the
// OUTPUT tab and used to settle pod buttons, so they refresh on the same
// three-second cadence as the pod registry.
export const GENERATION_STATUS_POLL_INTERVAL_MS = 3_000;

