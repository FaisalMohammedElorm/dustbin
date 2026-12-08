import { DOCUMENT_KIND_INFO, PHOTO_KIND_INFO } from '@/constants/labels';
import type { Requirement } from '@/domain/vehicle';

const DETAIL_LABELS: Record<Extract<Requirement, { kind: 'detail' }>['field'], string> = {
  make: 'Vehicle make',
  model: 'Vehicle model',
  year_of_manufacture: 'Year of manufacture',
  colour: 'Colour',
  registration_number: 'Registration number',
};

/** Human-readable name of a missing application item. */
export function requirementLabel(r: Requirement): string {
  switch (r.kind) {
    case 'detail':
      return DETAIL_LABELS[r.field];
    case 'photo':
      return `${PHOTO_KIND_INFO[r.photo].label} photo`;
    case 'document':
      return DOCUMENT_KIND_INFO[r.document].label;
    case 'expired':
      return `${DOCUMENT_KIND_INFO[r.document].label} (expired)`;
  }
}

