export interface DeviceLimits {
  maxActions: number;
  maxRunMs: number;
  maxHoldMs: number;
  maxPatterns: number;
  stateLeaseMs: number;
}

export const v2Limits: DeviceLimits = Object.freeze({
  maxActions: 5,
  maxRunMs: 30_000,
  maxHoldMs: 3_000,
  maxPatterns: 20,
  stateLeaseMs: 0,
});

export const v3Limits: DeviceLimits = Object.freeze({
  maxActions: 64,
  maxRunMs: 120_000,
  maxHoldMs: 30_000,
  maxPatterns: 20,
  stateLeaseMs: 450,
});

const V3_FIRMWARE = new Set(['mrv1-rust-ram-3', 'mrv1-rust-flash-3']);
const V3_CAPABILITIES = ['keyTap', 'mouseClick', 'pointClick', 'status', 'heldState'] as const;
const LIMIT_KEYS: readonly (keyof DeviceLimits)[] = [
  'maxActions',
  'maxRunMs',
  'maxHoldMs',
  'maxPatterns',
  'stateLeaseMs',
];

function sameLimits(value: DeviceLimits | undefined): boolean {
  if (!value || typeof value !== 'object' || !LIMIT_KEYS.every((key) => Number.isInteger(value[key]))) return false;
  return LIMIT_KEYS.every((key) => value[key] === v3Limits[key]);
}

/** Use V3 only after a complete handshake for the supported V3 firmware. */
export function limitsFor(probe?: {
  firmware: string;
  capabilities: readonly string[];
  limits?: DeviceLimits;
} | null): DeviceLimits {
  if (!probe || typeof probe.firmware !== 'string' || !V3_FIRMWARE.has(probe.firmware) ||
      !Array.isArray(probe.capabilities) ||
      !V3_CAPABILITIES.every((capability) => probe.capabilities.includes(capability)) ||
      !sameLimits(probe.limits)) return v2Limits;
  return v3Limits;
}
