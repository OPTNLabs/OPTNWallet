export const POOL_REFRESH_TIMEOUT_MS = 15_000;
// Reserve 11.5s for live discovery and cleanup within Merchant Pay's refresh.
// The optional REST snapshot runs in parallel from the start of discovery.
export const SNAPSHOT_TIMEOUT_MS = POOL_REFRESH_TIMEOUT_MS - 11_500;
