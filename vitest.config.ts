// Vitest config scoped to the comfy-dashboard distribution.
// Uses happy-dom environment for React component testing with global APIs.
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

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
        setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
        environment: 'happy-dom',
        globals: true,
        include: ['src/**/*.{test,spec}.{ts,tsx}'],
        passWithNoTests: true,
    },
});
