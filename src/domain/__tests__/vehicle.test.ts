import {
  applicationProgress,
  daysUntil,
  expiryState,
  missingRequirements,
  normaliseRegistration,
  operateBlock,
  parseDisplayDate,
  parseExifDate,
  requiredDocuments,
  requiredPhotos,
} from '@/domain/vehicle';
import { validateImageAsset } from '@/features/vehicles/pickers';
import type { VehiclePhotoKind } from '@/types/models';

const TODAY = new Date(2026, 11, 8); // 8 Dec 2026
const iso = (days: number) => {
  const d = new Date(TODAY);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const ALL: VehiclePhotoKind[] = ['front', 'rear', 'left_side', 'right_side', 'interior', 'waste_compartment', 'number_plate'];

const complete = {
  vehicle_type: 'tricycle' as const,
  make: 'Apsonic',
  model: 'Cargo',
  year_of_manufacture: 2021,
  colour: 'Blue',
  registration_number: 'GR 1234-24',
  photos: ALL.map((kind) => ({ kind })),
  documents: [
    { kind: 'registration' as const, expires_on: null },
    { kind: 'insurance' as const, expires_on: iso(200) },
    { kind: 'roadworthiness' as const, expires_on: iso(100) },
  ],
};

describe('vehicle requirements', () => {
  it('requires seven photos and three documents for motorised vehicles', () => {
    expect(requiredPhotos('medium_truck')).toHaveLength(7);
    expect(requiredDocuments('tricycle')).toEqual(['registration', 'insurance', 'roadworthiness']);
  });
  it('relaxes interior, plate and documents for bicycles', () => {
    expect(requiredPhotos('bicycle')).not.toContain('number_plate');
    expect(requiredPhotos('bicycle')).not.toContain('interior');
    expect(requiredDocuments('bicycle')).toEqual([]);
  });
  it('reports nothing missing for a complete application', () => {
    expect(missingRequirements(complete, TODAY)).toEqual([]);
    expect(applicationProgress(complete)).toEqual({ done: 15, total: 15 });
  });
  it('lists missing details, photos, documents and expired documents', () => {
    const partial = {
      ...complete,
      make: null,
      registration_number: null,
      photos: complete.photos.filter((p) => p.kind !== 'rear'),
      documents: [{ kind: 'insurance' as const, expires_on: iso(-1) }],
    };
    expect(missingRequirements(partial, TODAY)).toEqual([
      { kind: 'detail', field: 'make' },
      { kind: 'detail', field: 'registration_number' },
      { kind: 'photo', photo: 'rear' },
      { kind: 'document', document: 'registration' },
      { kind: 'expired', document: 'insurance' },
      { kind: 'document', document: 'roadworthiness' },
    ]);
  });
});

describe('expiry', () => {
  it('classifies expiry dates', () => {
    expect(expiryState(null, TODAY)).toBe('none');
    expect(expiryState(iso(-1), TODAY)).toBe('expired');
    expect(expiryState(iso(0), TODAY)).toBe('expiring');
    expect(expiryState(iso(30), TODAY)).toBe('expiring');
    expect(expiryState(iso(31), TODAY)).toBe('valid');
    expect(daysUntil(iso(7), TODAY)).toBe(7);
  });
});

describe('operateBlock', () => {
  const approvedVehicle = { status: 'approved' as const, status_reason: null, documents: complete.documents };
  it('allows an approved account with an approved, valid vehicle', () => {
    expect(operateBlock({ status: 'approved' }, approvedVehicle, TODAY)).toBeNull();
  });
  it('blocks every non-approved state with a reason', () => {
    expect(operateBlock({ status: 'approved' }, null, TODAY)?.action).toBe('apply');
    for (const status of ['not_submitted', 'pending_verification', 'under_review', 'info_required', 'rejected', 'suspended', 'expired'] as const) {
      expect(operateBlock({ status: 'approved' }, { ...approvedVehicle, status }, TODAY)).not.toBeNull();
    }
    expect(operateBlock({ status: 'suspended' }, approvedVehicle, TODAY)?.title).toBe('Account suspended');
    expect(operateBlock({ status: 'pending_verification' }, approvedVehicle, TODAY)).not.toBeNull();
  });
  it('blocks an approved vehicle whose document already expired', () => {
    const expired = { ...approvedVehicle, documents: [{ expires_on: iso(-2) }] };
    expect(operateBlock({ status: 'approved' }, expired, TODAY)?.title).toBe('Vehicle document expired');
  });
  it('blocks an approved vehicle overdue for re-inspection', () => {
    expect(operateBlock({ status: 'approved' }, { ...approvedVehicle, next_inspection_due: iso(-1) }, TODAY)?.title).toBe('Re-inspection overdue');
    expect(operateBlock({ status: 'approved' }, { ...approvedVehicle, next_inspection_due: iso(5) }, TODAY)).toBeNull();
  });
  it('shows the dispatch reason for info requests', () => {
    expect(operateBlock({ status: 'approved' }, { ...approvedVehicle, status: 'info_required', status_reason: 'Retake plate' }, TODAY)?.message).toBe('Retake plate');
  });
});

describe('parsing helpers', () => {
  it('parses DD/MM/YYYY dates strictly', () => {
    expect(parseDisplayDate('31/12/2027')).toBe('2027-12-31');
    expect(parseDisplayDate('1.2.2027')).toBe('2027-02-01');
    expect(parseDisplayDate('31/02/2027')).toBeNull();
    expect(parseDisplayDate('2027-12-31')).toBeNull();
  });
  it('normalises registration numbers', () => {
    expect(normaliseRegistration('  gr   1234-24 ')).toBe('GR 1234-24');
  });
  it('parses EXIF dates', () => {
    expect(parseExifDate('2026:05:01 10:20:30')?.getFullYear()).toBe(2026);
    expect(parseExifDate('nope')).toBeNull();
  });
});

describe('photo validation', () => {
  const base = { width: 1600, height: 1200, fileSize: 2_000_000, mimeType: 'image/jpeg', exif: null };
  it('accepts a clear recent photo', () => {
    expect(validateImageAsset(base, { checkAge: true }, TODAY)).toBeNull();
  });
  it('rejects small, wrong-type and old photos', () => {
    expect(validateImageAsset({ ...base, width: 400 }, { checkAge: false }, TODAY)).toMatch(/too small/);
    expect(validateImageAsset({ ...base, mimeType: 'image/gif' }, { checkAge: false }, TODAY)).toMatch(/JPEG/);
    expect(validateImageAsset({ ...base, exif: { DateTimeOriginal: '2025:01:01 09:00:00' } }, { checkAge: true }, TODAY)).toMatch(/6 months/);
    expect(validateImageAsset({ ...base, exif: { DateTimeOriginal: '2025:01:01 09:00:00' } }, { checkAge: false }, TODAY)).toBeNull();
  });
});
