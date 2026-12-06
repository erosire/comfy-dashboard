// Frontend polling configuration tests.
//
// These exact values protect the shared cadence used by both the GPU/pod
// registry poll and the selected-workflow generation-status poll, plus the
// host-aware default baseUrl resolution (localhost pages must stay on the
// localhost domain instead of crossing to the LAN IP).

import { describe, expect, it } from 'vitest';
import { LOCAL_AREA_NETWORK_HOST_NAME, LOCAL_AREA_NETWORK_DATABASE_PORT } from '../config';
import {
    BASE_URL_PARAM,
    GENERATION_STATUS_POLL_INTERVAL_MS,
    GPU_LIST_POLL_INTERVAL_MS,
    isMixedContentBlocked,
    resolveBaseUrl,
    resolveBaseUrlOverride,
    resolveDefaultBaseUrl
} from './config';

describe('frontend polling configuration', () => {
    it('uses a three-second interval for both server state lists', () => {
        expect({ GPU_LIST_POLL_INTERVAL_MS, GENERATION_STATUS_POLL_INTERVAL_MS }).toEqual({
            GPU_LIST_POLL_INTERVAL_MS: 3_000,
            GENERATION_STATUS_POLL_INTERVAL_MS: 3_000
        });
    });
});

describe('resolveDefaultBaseUrl', () => {
    // Exact URLs resolved per host domain — the LAN fallback is the default,
    // localhost is the one domain that swaps the IP for the loopback name.
    // Literals pin the Rust gateway's port so a config drift cannot silently
    // follow the constant.
    const LOCALHOST_URL = 'http://localhost:9000/v1/comfy';
    const LAN_URL = `http://${LOCAL_AREA_NETWORK_HOST_NAME}:9000/v1/comfy`;

    it('pins the Rust gateway port', () => {
        expect(LOCAL_AREA_NETWORK_DATABASE_PORT).toBe(9000);
    });

    it('uses the localhost domain when the page host domain is localhost', () => {
        expect(resolveDefaultBaseUrl('localhost')).toBe(LOCALHOST_URL);
    });

    it('falls back to the LAN IP for a LAN-hosted page', () => {
        expect(resolveDefaultBaseUrl(LOCAL_AREA_NETWORK_HOST_NAME)).toBe(LAN_URL);
    });

    it('falls back to the LAN IP for a custom-domain-hosted page', () => {
        expect(resolveDefaultBaseUrl('dashboard.example.com')).toBe(LAN_URL);
    });

    it('falls back to the LAN IP for the 127.0.0.1 IP (only the exact localhost domain swaps)', () => {
        expect(resolveDefaultBaseUrl('127.0.0.1')).toBe(LAN_URL);
    });

    it('matches localhost exactly (case-sensitive, no subdomain prefix)', () => {
        expect(resolveDefaultBaseUrl('LOCALHOST')).toBe(LAN_URL);
        expect(resolveDefaultBaseUrl('app.localhost')).toBe(LAN_URL);
    });

    it('falls back to the LAN IP when no hostname is available (non-browser import)', () => {
        expect(resolveDefaultBaseUrl('')).toBe(LAN_URL);
    });

    it('reads window.location.hostname when no hostname is injected (jsdom defaults to localhost)', () => {
        // Pins the production call-site path (context/store.tsx and
        // WorkflowDashboard default prop) — jsdom serves http://localhost:3000/.
        expect(window.location.hostname).toBe('localhost');
        expect(resolveDefaultBaseUrl()).toBe(LOCALHOST_URL);
    });
});



describe('runtime baseUrl override', () => {
    it('pins an HTTPS endpoint and trims trailing slashes', () => {
        expect(resolveBaseUrl('dashboard.example.com', '?baseUrl=https://home.erosire.com/v1/comfy///')).toBe(
            'https://home.erosire.com/v1/comfy'
        );
    });

    it('accepts http and rejects every other scheme', () => {
        expect(resolveBaseUrlOverride('?baseUrl=http://127.0.0.1:9000/v1/comfy')).toBe(
            'http://127.0.0.1:9000/v1/comfy'
        );
        expect(resolveBaseUrlOverride('?baseUrl=javascript:alert(1)')).toBeNull();
        expect(resolveBaseUrlOverride('?baseUrl=ftp://192.168.50.109/v1/comfy')).toBeNull();
        expect(resolveBaseUrlOverride('?baseUrl=not a url')).toBeNull();
        expect(resolveBaseUrlOverride('?baseUrl=')).toBeNull();
    });

    it('falls back to the host-aware default without an override', () => {
        expect(resolveBaseUrlOverride('')).toBeNull();
        expect(resolveBaseUrl('localhost', '')).toBe('http://localhost:9000/v1/comfy');
        expect(resolveBaseUrl('dashboard.example.com', '')).toBe(
            `http://${LOCAL_AREA_NETWORK_HOST_NAME}:9000/v1/comfy`
        );
    });

    it('reads the production query parameter name', () => {
        expect(BASE_URL_PARAM).toBe('baseUrl');
    });
});

describe('isMixedContentBlocked', () => {
    const LAN_API = `http://${LOCAL_AREA_NETWORK_HOST_NAME}:9000/v1/comfy`;

    it('flags a plain-http LAN API on an HTTPS page', () => {
        expect(isMixedContentBlocked(LAN_API, 'https:')).toBe(true);
    });

    it('does not flag outbound HTTPS, HTTP pages or loopback', () => {
        expect(isMixedContentBlocked('https://home.erosire.com/v1/comfy', 'https:')).toBe(false);
        expect(isMixedContentBlocked(LAN_API, 'http:')).toBe(false);
        expect(isMixedContentBlocked('http://localhost:9000/v1/comfy', 'https:')).toBe(false);
        expect(isMixedContentBlocked('http://127.0.0.1:9000/v1/comfy', 'https:')).toBe(false);
    });
});
