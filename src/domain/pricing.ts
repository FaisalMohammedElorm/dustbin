/**
 * Money formatting and service availability. Customers no longer see prices or
 * estimates; amounts are shown only for money actually recorded (payments,
 * payouts, dispatch-confirmed amounts).
 */
import type { ServiceCategory } from '@/types/models';

export function formatGhs(amount: number | null | undefined, opts: { decimals?: boolean } = {}): string {
  if (amount == null || Number.isNaN(Number(amount))) return '—';
  const n = Number(amount);
  const decimals = opts.decimals ?? !Number.isInteger(n);
  return `GHS ${n.toLocaleString('en-GH', { minimumFractionDigits: decimals ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/** Whether a service is offered in a locality (null locality list = everywhere active). */
export function isServiceAvailable(service: Pick<ServiceCategory, 'locality_codes'>, localityCode: string | null): boolean {
  if (!localityCode) return false;
  return service.locality_codes == null || service.locality_codes.includes(localityCode);
}
