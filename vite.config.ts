// Vite config for the comfy-dashboard distribution.
// `base` is set to "./" so all asset paths are relative — works on any GitHub Pages subpath.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Build identity for the header: "Comfy Dashboard <MM.DD.HHMMSS>". Only the
// UNIX timestamp (milliseconds) is composed HERE, once per build, because the
// label must name the artifact that was produced; src/frontend/build-label.ts
// formats it in the VIEWER's local timezone, so a UTC build host does not
// shift the stamp (see that file for the format).
const BUILD_TIMESTAMP = Date.now();

export default defineConfig({
    plugins: [react()],
    // Relative base path so the build works on GitHub Pages subpaths
    base: './',
    define: {
        // Compile-time constant — replaced with the literal build timestamp
        // in both dev and build output. Mirrored in vitest.config.ts (which
        // takes precedence under tests) and declared ambient in
        // src/vite-env.d.ts for `tsc --noEmit`.
        __APP_BUILD_TIMESTAMP__: JSON.stringify(BUILD_TIMESTAMP),
    },
    // Keep the development server on the requested dashboard port without affecting production builds.
    // `host: true` publishes the dev server on every interface, so a browser on the LAN can load
    // the dashboard and let it reach the Comfy service at the LAN address.
    server: {
        host: true,
        port: 8100,
        // Never watch the service's shared writable data root: chokidar
        // holding files under temporary/database while the underload service
        // writes them surfaces as sporadic EPERM failures on Windows.
        watch: {
            ignored: ['**/temporary/**']
        }
    },
    // `vite preview` has its own host setting; keep the built dashboard LAN-served too.
    preview: {
        host: true,
    },
    build: {
        outDir: 'dist',
    },
});
