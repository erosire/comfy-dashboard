// Vitest config scoped to the comfy-dashboard distribution.
// Uses jsdom environment for React component testing with global APIs.
import { defineConfig } from 'vitest/config';

// Same define as vite.config.ts: vitest.config.ts takes precedence over
// vite.config.ts under tests, so without this `__APP_BUILD_TIMESTAMP__` would
// be undefined inside test sources. Tests can compare against the same
// compile-time timestamp the shipped bundle formats.
const BUILD_TIMESTAMP = Date.now();

export default defineConfig({
    define: {
        __APP_BUILD_TIMESTAMP__: JSON.stringify(BUILD_TIMESTAMP),
    },
    test: {
        environment: 'jsdom',
        globals: true,
        include: ['src/**/*.{test,spec}.{ts,tsx}'],
        passWithNoTests: true,
    },
});
