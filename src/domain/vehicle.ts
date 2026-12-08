/**
 * Vehicle verification rules. These mirror the database functions in
 * supabase/migrations/20261208000000_vehicle_verification.sql
 * (vehicle_required_photos, vehicle_required_documents, vehicle_missing_requirements,
 * collector_block_reason). The server is authoritative; the app uses these to
 * guide the collector and to explain restrictions before a request is made.
 */
import type {
  CollectorProfile,
  VehicleDocument,
  VehicleDocumentKind,
  VehiclePhoto,
  VehiclePhotoKind,
  VehicleType,
  VehicleVerificationStatus,
  VehicleWithFiles,
} from '@/types/models';

export const ALL_PHOTO_KINDS: VehiclePhotoKind[] = [
  'front',
  'rear',
  'left_side',
  'right_side',
  'interior',
  'waste_compartment',
  'number_plate',
];
export const ALL_DOCUMENT_KINDS: VehicleDocumentKind[] = ['registration', 'insurance', 'roadworthiness'];

/** Mirrors public.vehicle_checklist_items(); every item must pass for approval. */
export const CHECKLIST_ITEMS = [
  'clean_and_hygienic',
  'mechanical_condition',
  'no_significant_damage',
  'roadworthy',
  'waste_storage_capacity',
  'leak_proof',
  'safety_equipment',
  'regulatory_compliant',
] as const;
export type ChecklistItem = (typeof CHECKLIST_ITEMS)[number];
/** Items used by inspections recorded before the checklist was extended. */
export type LegacyChecklistItem = 'good_condition' | 'suitable_for_waste';

export const isMotorised = (type: VehicleType) => type !== 'bicycle';

export function requiredPhotos(type: VehicleType): VehiclePhotoKind[] {
  return type === 'bicycle' ? ['front', 'rear', 'left_side', 'right_side', 'waste_compartment'] : ALL_PHOTO_KINDS;
}

/** Registration, insurance and roadworthiness apply to motorised vehicles. */
export function requiredDocuments(type: VehicleType): VehicleDocumentKind[] {
  return isMotorised(type) ? ALL_DOCUMENT_KINDS : [];
}

export const documentNeedsExpiry = (kind: VehicleDocumentKind) => kind === 'insurance' || kind === 'roadworthiness';

/** Statuses in which the collector may change details, photos and documents directly. */
export const EDITABLE_STATUSES: VehicleVerificationStatus[] = ['not_submitted', 'info_required', 'rejected'];
export const isEditable = (status: VehicleVerificationStatus) => EDITABLE_STATUSES.includes(status);
/** Statuses in which documents are renewed (held for review) rather than replaced. */
export const canRenewDocuments = (status: VehicleVerificationStatus) => status === 'approved' || status === 'expired';

/** Whole days from today (local) until an ISO date (yyyy-mm-dd). Negative = past. */
export function daysUntil(isoDate: string, today = new Date()): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = Date.UTC(y, m - 1, d);
  const base = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((target - base) / 86_400_000);
}

export type ExpiryState = 'none' | 'valid' | 'expiring' | 'expired';

/** Expired = before today; expiring = within 30 days. */
export function expiryState(expiresOn: string | null | undefined, today = new Date()): ExpiryState {
  if (!expiresOn) return 'none';
  const days = daysUntil(expiresOn, today);
  if (days < 0) return 'expired';
  if (days <= 30) return 'expiring';
  return 'valid';
}

export type Requirement =
  | { kind: 'detail'; field: 'make' | 'model' | 'year_of_manufacture' | 'colour' | 'registration_number' }
  | { kind: 'photo'; photo: VehiclePhotoKind }
  | { kind: 'document'; document: VehicleDocumentKind }
  | { kind: 'expired'; document: VehicleDocumentKind };

/** What still blocks submission, in the same order the server reports it. */
export function missingRequirements(
  v: Pick<VehicleWithFiles, 'vehicle_type' | 'make' | 'model' | 'year_of_manufacture' | 'colour' | 'registration_number'> & {
    photos: Pick<VehiclePhoto, 'kind'>[];
    documents: Pick<VehicleDocument, 'kind' | 'expires_on'>[];
  },
  today = new Date(),
): Requirement[] {
  const out: Requirement[] = [];
  for (const field of ['make', 'model', 'year_of_manufacture', 'colour'] as const) {
    if (v[field] == null || v[field] === '') out.push({ kind: 'detail', field });
  }
  if (isMotorised(v.vehicle_type) && !v.registration_number) out.push({ kind: 'detail', field: 'registration_number' });
  for (const photo of requiredPhotos(v.vehicle_type)) {
    if (!v.photos.some((p) => p.kind === photo)) out.push({ kind: 'photo', photo });
  }
  for (const document of requiredDocuments(v.vehicle_type)) {
    const doc = v.documents.find((d) => d.kind === document);
    if (!doc) out.push({ kind: 'document', document });
    else if (expiryState(doc.expires_on, today) === 'expired') out.push({ kind: 'expired', document });
  }
  return out;
}

/** Progress of an application as completed / total required items. */
export function applicationProgress(v: Parameters<typeof missingRequirements>[0]): { done: number; total: number } {
  const total = 4 + (isMotorised(v.vehicle_type) ? 1 : 0) + requiredPhotos(v.vehicle_type).length + requiredDocuments(v.vehicle_type).length;
  return { done: total - missingRequirements(v).length, total };
}

export type OperateBlock = { title: string; message: string; tone: 'warning' | 'danger' | 'info'; action: 'apply' | 'view' | 'support' };

/**
 * Why a collector cannot operate (null = they can). Mirrors collector_block_reason()
 * so the home screen explains the restriction before the server rejects a request.
 */
export function operateBlock(
  account: Pick<CollectorProfile, 'status'> | null | undefined,
  vehicle:
    | (Pick<VehicleWithFiles, 'status' | 'status_reason'> & {
        documents: Pick<VehicleDocument, 'expires_on'>[];
        next_inspection_due?: string | null;
      })
    | null
    | undefined,
  today = new Date(),
): OperateBlock | null {
  if (account?.status === 'suspended') {
    return { title: 'Account suspended', message: 'Your collector account is suspended. Contact DustBin support.', tone: 'danger', action: 'support' };
  }
  if (!vehicle || vehicle.status === 'not_submitted') {
    return {
      title: 'Verify your vehicle',
      message: 'Submit your vehicle details, photos and documents. You can go online and accept jobs once DustBin approves your vehicle.',
      tone: 'warning',
      action: 'apply',
    };
  }
  switch (vehicle.status) {
    case 'pending_verification':
    case 'under_review':
      return {
        title: 'Vehicle verification in progress',
        message: 'DustBin is reviewing your vehicle. We’ll notify you as soon as it’s approved.',
        tone: 'info',
        action: 'view',
      };
    case 'info_required':
      return {
        title: 'More information needed',
        message: vehicle.status_reason ?? 'DustBin needs more information about your vehicle.',
        tone: 'warning',
        action: 'apply',
      };
    case 'rejected':
      return {
        title: 'Vehicle not approved',
        message: vehicle.status_reason ?? 'Your vehicle was not approved. Review the reason and resubmit.',
        tone: 'danger',
        action: 'apply',
      };
    case 'suspended':
      return {
        title: 'Vehicle verification suspended',
        message: vehicle.status_reason ?? 'Your vehicle verification is suspended. Contact DustBin support.',
        tone: 'danger',
        action: 'support',
      };
    case 'expired':
      return {
        title: 'Vehicle document expired',
        message: 'Upload a renewed document to go online again.',
        tone: 'danger',
        action: 'view',
      };
  }
  if (vehicle.documents.some((d) => expiryState(d.expires_on, today) === 'expired')) {
    return { title: 'Vehicle document expired', message: 'Upload a renewed document to go online again.', tone: 'danger', action: 'view' };
  }
  if (vehicle.next_inspection_due && daysUntil(vehicle.next_inspection_due, today) < 0) {
    return {
      title: 'Re-inspection overdue',
      message: 'Your vehicle is overdue for its re-inspection. Contact DustBin to book it.',
      tone: 'danger',
      action: 'support',
    };
  }
  if (account?.status !== 'approved') {
    return { title: 'Account awaiting verification', message: 'DustBin is verifying your collector account.', tone: 'info', action: 'view' };
  }
  return null;
}

/** Parses "DD/MM/YYYY" (also "-" or "." separators) to an ISO date, or null if invalid. */
export function parseDisplayDate(input: string): string | null {
  const m = input.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function formatIsoDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Registration numbers are stored upper-case with single spaces (as the server does). */
export const normaliseRegistration = (input: string) => input.trim().replace(/\s+/g, ' ').toUpperCase();
export const REGISTRATION_PATTERN = /^[A-Z0-9][A-Z0-9 -]{1,19}$/;

/** EXIF "YYYY:MM:DD HH:MM:SS" → Date, or null. */
export function parseExifDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const m = value.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Vehicle photos must be recent: at most this many days old when the date is known. */
export const MAX_PHOTO_AGE_DAYS = 180;
export const MIN_PHOTO_SIDE = 480;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
