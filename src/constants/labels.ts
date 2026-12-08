import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { ComponentProps } from 'react';

import { STATUS_LABEL } from '@/domain/job-status';
import type { ChecklistItem, LegacyChecklistItem } from '@/domain/vehicle';
import type {
  AppRole,
  CollectorStatus,
  DropoffStatus,
  JobStatus,
  MaterialType,
  PaymentMethod,
  PaymentStatus,
  TicketCategory,
  TicketStatus,
  InspectionMethod,
  VehicleDocumentKind,
  VehiclePhotoKind,
  VehicleType,
  VehicleVerificationStatus,
} from '@/types/models';

export type IconName = ComponentProps<typeof MaterialCommunityIcons>['name'];
export type Tone = 'neutral' | 'info' | 'warning' | 'success' | 'danger';

/** Icons stored in configuration tables are validated before use. */
export function iconOr(name: string | null | undefined, fallback: IconName): IconName {
  return name && name in MaterialCommunityIcons.glyphMap ? (name as IconName) : fallback;
}

export const ROLE_INFO: Record<AppRole, { label: string; description: string; icon: IconName }> = {
  customer: { label: 'Customer', description: 'Request waste pickups for your home or business.', icon: 'home-variant-outline' },
  collector: { label: 'Collector', description: 'Tricycle or truck operator completing pickup jobs.', icon: 'truck-outline' },
  partner: { label: 'Recycling partner', description: 'Receive and confirm recyclable material drop-offs.', icon: 'recycle' },
  ops: { label: 'Dispatch', description: 'DustBin operations team.', icon: 'headset' },
};

export const JOB_STATUS: Record<JobStatus, { label: string; tone: Tone; icon: IconName }> = {
  pending: { label: STATUS_LABEL.pending, tone: 'warning', icon: 'clock-outline' },
  assigned: { label: STATUS_LABEL.assigned, tone: 'info', icon: 'account-arrow-right-outline' },
  accepted: { label: STATUS_LABEL.accepted, tone: 'info', icon: 'account-check-outline' },
  en_route: { label: STATUS_LABEL.en_route, tone: 'info', icon: 'truck-fast-outline' },
  arrived: { label: STATUS_LABEL.arrived, tone: 'info', icon: 'map-marker-check-outline' },
  collecting: { label: STATUS_LABEL.collecting, tone: 'info', icon: 'delete-restore' },
  completed: { label: STATUS_LABEL.completed, tone: 'success', icon: 'check-circle-outline' },
  cancelled: { label: STATUS_LABEL.cancelled, tone: 'neutral', icon: 'close-circle-outline' },
  failed: { label: STATUS_LABEL.failed, tone: 'danger', icon: 'lifebuoy' },
};

export const VEHICLES: Record<VehicleType, { label: string; icon: IconName }> = {
  bicycle: { label: 'Bicycle', icon: 'bicycle-cargo' },
  tricycle: { label: 'Tricycle (aboboyaa)', icon: 'rickshaw' },
  medium_truck: { label: 'Medium truck', icon: 'truck-outline' },
  large_truck: { label: 'Large truck', icon: 'dump-truck' },
};

export const SERVICE_ICONS: Record<string, IconName> = {
  basic: 'rickshaw',
  premium: 'truck-outline',
  advanced: 'dump-truck',
  industrial: 'factory',
};

export const COLLECTOR_STATUS: Record<CollectorStatus, { label: string; tone: Tone }> = {
  pending_verification: { label: 'Awaiting verification', tone: 'warning' },
  approved: { label: 'Verified', tone: 'success' },
  suspended: { label: 'Suspended', tone: 'danger' },
};

export const PAYMENT_METHODS: Record<PaymentMethod, { label: string; short: string; icon: IconName }> = {
  cash: { label: 'Cash on pickup', short: 'Cash', icon: 'cash' },
  mobile_money: { label: 'Mobile Money on pickup', short: 'Mobile Money', icon: 'cellphone' },
  card: { label: 'Card', short: 'Card', icon: 'credit-card-outline' },
};

export const PAYMENT_STATUS: Record<PaymentStatus | 'none', { label: string; tone: Tone }> = {
  none: { label: 'Not yet paid', tone: 'neutral' },
  pending: { label: 'Payment pending', tone: 'warning' },
  successful: { label: 'Paid', tone: 'success' },
  failed: { label: 'Payment failed', tone: 'danger' },
  refund_pending: { label: 'Refund pending', tone: 'warning' },
  refunded: { label: 'Refunded', tone: 'neutral' },
};

export const MATERIALS: Record<MaterialType, { label: string; icon: IconName }> = {
  plastic: { label: 'Plastic', icon: 'bottle-soda-classic-outline' },
  metal: { label: 'Metal', icon: 'nut' },
  paper: { label: 'Paper & card', icon: 'package-variant' },
  glass: { label: 'Glass', icon: 'glass-fragile' },
  organic: { label: 'Organic', icon: 'leaf' },
  e_waste: { label: 'E-waste', icon: 'cellphone-cog' },
  mixed: { label: 'Mixed', icon: 'shape-outline' },
};

export const DROPOFF_STATUS: Record<DropoffStatus, { label: string; tone: Tone }> = {
  pending: { label: 'Awaiting confirmation', tone: 'warning' },
  received: { label: 'Received', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
};

export const TICKET_CATEGORIES: Record<TicketCategory, { label: string; icon: IconName }> = {
  missed_pickup: { label: 'Missed or late pickup', icon: 'clock-alert-outline' },
  complaint: { label: 'Service complaint', icon: 'comment-alert-outline' },
  payment: { label: 'Payment issue', icon: 'cash-remove' },
  damage: { label: 'Damage or spillage', icon: 'alert-octagon-outline' },
  account: { label: 'Account help', icon: 'account-question-outline' },
  other: { label: 'Something else', icon: 'help-circle-outline' },
};

export const TICKET_STATUS: Record<TicketStatus, { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'warning' },
  in_progress: { label: 'In progress', tone: 'info' },
  resolved: { label: 'Resolved', tone: 'success' },
};

// ---------------------------------------------------------------------------
// Vehicle verification
// ---------------------------------------------------------------------------
export const VEHICLE_STATUS: Record<VehicleVerificationStatus, { label: string; tone: Tone; icon: IconName; description: string }> = {
  not_submitted: {
    label: 'Not submitted',
    tone: 'neutral',
    icon: 'file-document-edit-outline',
    description: 'Complete your vehicle details, photos and documents, then submit them for verification.',
  },
  pending_verification: {
    label: 'Pending verification',
    tone: 'warning',
    icon: 'timer-sand',
    description: 'Your application is in the queue. DustBin will start reviewing it soon.',
  },
  under_review: {
    label: 'Under review',
    tone: 'info',
    icon: 'magnify-scan',
    description: 'DustBin is checking your vehicle, photos and documents. A physical inspection may be arranged.',
  },
  info_required: {
    label: 'Additional information required',
    tone: 'warning',
    icon: 'alert-circle-outline',
    description: 'DustBin needs more from you. Update your application and submit it again.',
  },
  approved: {
    label: 'Approved',
    tone: 'success',
    icon: 'shield-check',
    description: 'Your vehicle is verified. You can go online and accept pickups.',
  },
  rejected: {
    label: 'Rejected',
    tone: 'danger',
    icon: 'close-octagon-outline',
    description: 'Your vehicle was not approved. Fix the issues below and submit again, or register a different vehicle.',
  },
  suspended: {
    label: 'Suspended',
    tone: 'danger',
    icon: 'pause-octagon-outline',
    description: 'Your vehicle verification is suspended. Contact DustBin support to resolve it.',
  },
  expired: {
    label: 'Expired',
    tone: 'danger',
    icon: 'calendar-alert',
    description: 'A required document has expired. Upload the renewed document to go online again.',
  },
};

export const PHOTO_KIND_INFO: Record<VehiclePhotoKind, { label: string; hint: string; icon: IconName }> = {
  front: { label: 'Front view', hint: 'Whole front of the vehicle, lights visible', icon: 'car-arrow-right' },
  rear: { label: 'Rear view', hint: 'Whole back of the vehicle', icon: 'car-arrow-left' },
  left_side: { label: 'Left side', hint: 'Full left side, front to back', icon: 'arrow-left-bold-box-outline' },
  right_side: { label: 'Right side', hint: 'Full right side, front to back', icon: 'arrow-right-bold-box-outline' },
  interior: { label: 'Interior', hint: 'Driver’s cab or seat area', icon: 'car-seat' },
  waste_compartment: { label: 'Waste compartment', hint: 'Inside the bin or cargo area, showing covers and seals', icon: 'delete-variant' },
  number_plate: { label: 'Number plate', hint: 'Close-up, every character readable', icon: 'card-text-outline' },
};

export const DOCUMENT_KIND_INFO: Record<VehicleDocumentKind, { label: string; hint: string; icon: IconName }> = {
  registration: { label: 'Vehicle registration', hint: 'DVLA registration document', icon: 'file-certificate-outline' },
  insurance: { label: 'Insurance certificate', hint: 'Current certificate covering this vehicle', icon: 'shield-car' },
  roadworthiness: { label: 'Roadworthiness certificate', hint: 'Current DVLA roadworthy certificate', icon: 'clipboard-check-outline' },
};

export const CHECKLIST_INFO: Record<ChecklistItem | LegacyChecklistItem, { label: string; detail: string }> = {
  clean_and_hygienic: { label: 'Clean, hygienic and maintained', detail: 'No build-up of waste residue, odour or pests' },
  mechanical_condition: { label: 'Good mechanical condition', detail: 'Engine, brakes, steering, lights and tyres in working order' },
  no_significant_damage: { label: 'Free from significant physical damage', detail: 'No structural damage, sharp edges or broken panels' },
  roadworthy: { label: 'Safe and roadworthy', detail: 'Safe to drive loaded on public roads' },
  waste_storage_capacity: { label: 'Adequate waste storage capacity', detail: 'Compartment size and design fit the service tier' },
  leak_proof: { label: 'Prevents leakage and spillage', detail: 'Sealed compartment, covers or nets in place' },
  safety_equipment: { label: 'Safety equipment present', detail: 'Reflective markings, gloves, first-aid kit and fire extinguisher where required' },
  regulatory_compliant: { label: 'Meets road safety and waste transport rules', detail: 'Valid plates, markings and permits' },
  good_condition: { label: 'Good physical and mechanical condition', detail: 'Earlier checklist item' },
  suitable_for_waste: { label: 'Suitable for waste collection', detail: 'Earlier checklist item' },
};

export const INSPECTION_METHOD: Record<InspectionMethod, { label: string; icon: IconName }> = {
  remote: { label: 'Photo & document review', icon: 'image-search-outline' },
  physical: { label: 'Physical inspection', icon: 'account-hard-hat-outline' },
};

/** Audit log action names → readable text. */
export function vehicleEventLabel(action: string): string {
  const map: Record<string, string> = {
    created: 'Application opened',
    submitted: 'Submitted for verification',
    resubmitted: 'Resubmitted',
    review_started: 'Review started',
    info_requested: 'More information requested',
    approved: 'Approved',
    rejected: 'Rejected',
    suspended: 'Suspended',
    reinstated: 'Reinstated',
    revoked: 'Approval revoked',
    expired: 'Expired (document out of date)',
    replaced: 'Replaced by a new vehicle',
    renewal_submitted: 'Document renewal submitted',
    renewal_accepted: 'Document renewal accepted',
    renewal_rejected: 'Document renewal rejected',
    remote_inspection_passed: 'Photo & document review passed',
    remote_inspection_failed: 'Photo & document review failed',
    physical_inspection_passed: 'Physical inspection passed',
    physical_inspection_failed: 'Physical inspection failed',
    physical_inspection_required: 'Physical inspection required',
    physical_inspection_waived: 'Physical inspection waived',
  };
  return map[action] ?? action.replace(/_/g, ' ');
}
