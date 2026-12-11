/// <reference types="vite/client" />

// Vite client types provide ambient module declarations for asset imports
// (e.g. `import './app.css'`), which the TypeScript compiler would otherwise
// reject during `tsc --noEmit`.

// Compile-time constant injected by Vite `define` (vite.config.ts +
// vitest.config.ts: __APP_BUILD_TIMESTAMP__: JSON.stringify(Date.now())).
// Ambient declaration keeps `tsc --noEmit` happy; the runtime value only
// exists in Vite dev/build output.
declare const __APP_BUILD_TIMESTAMP__: number;
