import type { CapabilitySnapshot } from '../../contracts/ipc.js';

export type WindowPickerError = {
  readonly kind: 'probe' | 'lost';
  readonly code: string;
};

export type WindowCapability = {
  readonly kind: 'capture' | 'recognition' | 'input' | 'evidence';
  readonly status: 'verified' | 'unverified' | 'unknown' | 'failed';
};

export function windowCapabilities(
  snapshot: CapabilitySnapshot | undefined,
): readonly WindowCapability[] {
  const probe = snapshot?.probe;
  const input = probe?.status ?? 'unverified';
  const before = probe?.before !== undefined;
  const after = probe?.after !== undefined;
  return [
    { kind: 'capture', status: before || after ? 'verified' : 'unverified' },
    { kind: 'recognition', status: 'unknown' },
    { kind: 'input', status: input === 'no_accepted_mode' ? 'failed' : input },
    { kind: 'evidence', status: before && after ? 'verified' : 'unverified' },
  ];
}
