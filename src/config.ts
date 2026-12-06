// Local environment constants — standalone replacement for the monorepo's
// @config/environment package (config/environment/src/host.ts + src/port.ts),
// which cannot be published to npm. Constant names are unchanged so imports are
// a drop-in swap, but the Comfy API port below targets the Rust-native gateway
// (9000), which runs alongside the TypeScript service's 5000 so both can be up
// at the same time.

// Standard local area network host name (config/environment/src/host.ts).
export const LOCAL_AREA_NETWORK_HOST_NAME = '192.168.50.109';

// List of ports available. The dashboard only dials the Comfy gateway; it is
// 9000 in the Rust server (the TypeScript service keeps 5000).
export const LOCAL_AREA_NETWORK_DATABASE_PORT = 9000;
export const LOCAL_AREA_NETWORK_STORYBOARD_PORT = 5252;
export const LOCAL_AREA_NETWORK_PROVIDER_PORT = 8800;
