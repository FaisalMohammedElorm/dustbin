import { Platform } from 'react-native';

import { MIN_PHOTO_SIDE } from '@/domain/vehicle';
import { supabasePublishableKey, supabaseUrl } from '@/lib/supabase';
import { getSupabase, rpc, unwrap } from '@/services/client';
import { compressImage, type LocalPhoto } from '@/services/photos';
import type {
  InspectionEvidence,
  InspectionMethod,
  VehicleAppointment,
  VehicleDocumentHistory,
  Vehicle,
  VehicleDocument,
  VehicleDocumentKind,
  VehicleEvent,
  VehicleForReview,
  VehicleInspection,
  VehiclePhoto,
  VehiclePhotoKind,
  VehicleType,
  VehicleWithFiles,
} from '@/types/models';

/*
 * Vehicle verification. Files go to the private "vehicle-files" bucket at
 * <collector>/<vehicle>/<photos|documents>/<kind>/<file>; storage policies and the
 * register_* functions re-check ownership and application state on the server.
 */
const BUCKET = 'vehicle-files';
const WITH_FILES = '*, photos:vehicle_photos(*), documents:vehicle_documents(*)';

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
export async function fetchMyVehicle(collectorId: string) {
  return unwrap<VehicleWithFiles | null>(
    await getSupabase().from('vehicles').select(WITH_FILES).eq('collector_id', collectorId).eq('is_current', true).maybeSingle(),
  );
}

export async function fetchVehicleForReview(id: string) {
  return unwrap<VehicleForReview | null>(
    await getSupabase()
      .from('vehicles')
      .select(
        `${WITH_FILES}, collector:profiles!vehicles_collector_id_fkey(id, full_name, phone, collector_profile:collector_profiles(status, is_available, service_area))`,
      )
      .eq('id', id)
      .maybeSingle(),
  );
}

export type VehicleQueueItem = Pick<
  Vehicle,
  | 'id'
  | 'collector_id'
  | 'vehicle_type'
  | 'make'
  | 'model'
  | 'registration_number'
  | 'colour'
  | 'status'
  | 'status_reason'
  | 'physical_inspection_required'
  | 'submitted_at'
  | 'approved_at'
  | 'updated_at'
> & {
  collector: { id: string; full_name: string; phone: string } | null;
  documents: Pick<VehicleDocument, 'kind' | 'expires_on' | 'pending_storage_path'>[];
};

/** Dispatch: every collector's current vehicle (RLS restricts this to ops). */
export async function fetchVehicleQueue() {
  return unwrap<VehicleQueueItem[]>(
    await getSupabase()
      .from('vehicles')
      .select(
        'id, collector_id, vehicle_type, make, model, registration_number, colour, status, status_reason, physical_inspection_required, submitted_at, approved_at, updated_at, collector:profiles!vehicles_collector_id_fkey(id, full_name, phone), documents:vehicle_documents(kind, expires_on, pending_storage_path)',
      )
      .eq('is_current', true)
      .order('submitted_at', { ascending: true, nullsFirst: false })
      .limit(500),
  );
}

export async function fetchVehicleEvents(vehicleId: string) {
  return unwrap<VehicleEvent[]>(
    await getSupabase()
      .from('vehicle_verification_events')
      .select('id, vehicle_id, action, from_status, to_status, reason, created_at, actor:profiles!vehicle_verification_events_actor_id_fkey(full_name, role)')
      .eq('vehicle_id', vehicleId)
      .order('id', { ascending: false }),
  );
}

export async function fetchVehicleInspections(vehicleId: string) {
  return unwrap<VehicleInspection[]>(
    await getSupabase()
      .from('vehicle_inspections')
      .select('*, inspector:profiles!vehicle_inspections_inspector_id_fkey(full_name), evidence:vehicle_inspection_evidence(id, storage_path, mime_type, caption, uploaded_at)')
      .eq('vehicle_id', vehicleId)
      .order('id', { ascending: false }),
  );
}

export async function fetchVehicleAppointments(vehicleId: string) {
  return unwrap<VehicleAppointment[]>(
    await getSupabase()
      .from('vehicle_inspection_appointments')
      .select('*')
      .eq('vehicle_id', vehicleId)
      .order('scheduled_for', { ascending: false })
      .limit(20),
  );
}

export async function fetchDocumentHistory(vehicleId: string) {
  return unwrap<VehicleDocumentHistory[]>(
    await getSupabase().from('vehicle_document_history').select('*').eq('vehicle_id', vehicleId).order('id', { ascending: false }).limit(50),
  );
}

export async function signedVehicleUrls(paths: string[]): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const { data, error } = await getSupabase().storage.from(BUCKET).createSignedUrls(paths, 60 * 60);
  if (error) throw new Error(error.message);
  const out: Record<string, string> = {};
  for (const d of data) if (d.path && d.signedUrl) out[d.path] = d.signedUrl;
  return out;
}

// ---------------------------------------------------------------------------
// Uploads (with progress)
// ---------------------------------------------------------------------------
export type UploadFile = { uri: string; mimeType: 'image/jpeg' | 'application/pdf'; name: string };
export type ProgressFn = (fraction: number) => void;

function storageErrorMessage(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: string; error?: string };
    const msg = parsed.message ?? parsed.error;
    if (msg && /row-level security|unauthorized/i.test(msg)) return 'Upload not allowed. Your application may be under review.';
    if (msg && /maximum allowed size|payload too large/i.test(msg)) return 'This file is larger than 10 MB.';
    if (msg && /mime type/i.test(msg)) return 'Upload a photo or a PDF.';
    if (msg) return msg;
  } catch {
    // fall through
  }
  return `Upload failed (${status}). Try again.`;
}

/**
 * Uploads to Supabase Storage with XMLHttpRequest so we can report progress
 * (supabase-js storage uploads do not expose progress events).
 */
export async function uploadWithProgress(path: string, file: UploadFile, onProgress?: ProgressFn): Promise<void> {
  const { data } = await getSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Your session has expired. Sign in again.');

  const body = new FormData();
  if (Platform.OS === 'web') {
    const blob = await (await fetch(file.uri)).blob();
    body.append('file', blob, file.name);
  } else {
    // React Native streams the file from its URI; no need to load it into memory.
    body.append('file', { uri: file.uri, name: file.name, type: file.mimeType } as unknown as Blob);
  }
  const url = `${supabaseUrl}/storage/v1/object/${BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('apikey', supabasePublishableKey);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.timeout = 120_000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(Math.min(0.99, e.loaded / e.total));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve();
      } else {
        reject(new Error(storageErrorMessage(xhr.status, xhr.responseText)));
      }
    };
    xhr.onerror = () => reject(new Error('Network request failed'));
    xhr.ontimeout = () => reject(new Error('The upload timed out. Check your connection and try again.'));
    xhr.send(body);
  });
}

const fileName = (ext: string) => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

/** Best-effort cleanup of a file that was replaced (allowed only while editable). */
async function removeReplaced(path: string | null | undefined) {
  if (!path) return;
  await getSupabase().storage.from(BUCKET).remove([path]).catch(() => undefined);
}

export async function uploadVehiclePhoto(a: {
  collectorId: string;
  vehicleId: string;
  kind: VehiclePhotoKind;
  photo: LocalPhoto;
  replacing?: string | null;
  onProgress?: ProgressFn;
}): Promise<VehiclePhoto> {
  const img = await compressImage(a.photo);
  if (Math.min(img.width, img.height) < MIN_PHOTO_SIDE) {
    throw new Error(`This photo is too small to review. Use a clear photo at least ${MIN_PHOTO_SIDE} pixels on each side.`);
  }
  const path = `${a.collectorId}/${a.vehicleId}/photos/${a.kind}/${fileName('jpg')}`;
  await uploadWithProgress(path, { uri: img.uri, mimeType: 'image/jpeg', name: 'photo.jpg' }, a.onProgress);
  const row = await rpc<VehiclePhoto>('register_vehicle_photo', {
    p_vehicle_id: a.vehicleId,
    p_kind: a.kind,
    p_storage_path: path,
    p_width: img.width,
    p_height: img.height,
  });
  await removeReplaced(a.replacing);
  return row;
}

export type PickedDocument = { uri: string; mimeType: string; name: string; width?: number; height?: number };

export async function uploadVehicleDocument(a: {
  collectorId: string;
  vehicleId: string;
  kind: VehicleDocumentKind;
  file: PickedDocument;
  documentNumber: string;
  expiresOn: string | null;
  replacing?: string | null;
  onProgress?: ProgressFn;
}): Promise<VehicleDocument> {
  let upload: UploadFile;
  if (a.file.mimeType === 'application/pdf') {
    upload = { uri: a.file.uri, mimeType: 'application/pdf', name: 'document.pdf' };
  } else {
    // Photos of documents (JPEG/PNG/HEIC) are normalised to JPEG.
    const img = await compressImage(a.file);
    upload = { uri: img.uri, mimeType: 'image/jpeg', name: 'document.jpg' };
  }
  const path = `${a.collectorId}/${a.vehicleId}/documents/${a.kind}/${fileName(upload.mimeType === 'application/pdf' ? 'pdf' : 'jpg')}`;
  await uploadWithProgress(path, upload, a.onProgress);
  const row = await rpc<VehicleDocument>('register_vehicle_document', {
    p_vehicle_id: a.vehicleId,
    p_kind: a.kind,
    p_storage_path: path,
    p_mime_type: upload.mimeType,
    p_document_number: a.documentNumber,
    p_expires_on: a.expiresOn,
  });
  // Replaced documents are kept on the server as document history (not deleted).
  return row;
}

// ---------------------------------------------------------------------------
// Collector actions
// ---------------------------------------------------------------------------
export const startVehicleApplication = (vehicleType: VehicleType) =>
  rpc<Vehicle>('start_vehicle_application', { p_vehicle_type: vehicleType });

export type VehicleDetailsInput = {
  vehicleId: string;
  vehicleType: VehicleType;
  make: string;
  model: string;
  registrationNumber: string;
  year: number;
  colour: string;
};
export const saveVehicleDetails = (i: VehicleDetailsInput) =>
  rpc<Vehicle>('save_vehicle_details', {
    p_vehicle_id: i.vehicleId,
    p_vehicle_type: i.vehicleType,
    p_make: i.make,
    p_model: i.model,
    p_registration_number: i.registrationNumber,
    p_year_of_manufacture: i.year,
    p_colour: i.colour,
  });

export const submitVehicleApplication = (vehicleId: string) => rpc<Vehicle>('submit_vehicle_application', { p_vehicle_id: vehicleId });
export const runComplianceChecks = () => rpc<number>('run_vehicle_compliance_checks');
export const updateServiceArea = (area: string) => rpc<unknown>('update_service_area', { p_service_area: area });

// ---------------------------------------------------------------------------
// Dispatch actions
// ---------------------------------------------------------------------------
export const startVehicleReview = (id: string) => rpc<Vehicle>('start_vehicle_review', { p_vehicle_id: id });
export const requestVehicleInfo = (id: string, reason: string) => rpc<Vehicle>('request_vehicle_info', { p_vehicle_id: id, p_reason: reason });
export const approveVehicle = (id: string, note: string) => rpc<Vehicle>('approve_vehicle', { p_vehicle_id: id, p_note: note });
export const rejectVehicle = (id: string, reason: string) => rpc<Vehicle>('reject_vehicle', { p_vehicle_id: id, p_reason: reason });
export const suspendVehicle = (id: string, reason: string) => rpc<Vehicle>('suspend_vehicle', { p_vehicle_id: id, p_reason: reason });
export const reinstateVehicle = (id: string, note: string) => rpc<Vehicle>('reinstate_vehicle', { p_vehicle_id: id, p_note: note });
export const revokeVehicle = (id: string, reason: string) => rpc<Vehicle>('revoke_vehicle', { p_vehicle_id: id, p_reason: reason });
export const setPhysicalInspection = (id: string, required: boolean) =>
  rpc<Vehicle>('set_vehicle_physical_inspection', { p_vehicle_id: id, p_required: required });

export type InspectionInput = {
  vehicleId: string;
  method: InspectionMethod;
  checklist: Record<string, boolean>;
  location: string;
  notes: string;
  inspectedAt: string | null;
  /** Optional periodic re-inspection date (ISO date). */
  nextDue?: string | null;
};
export const recordInspection = (i: InspectionInput) =>
  rpc<VehicleInspection>('record_vehicle_inspection', {
    p_vehicle_id: i.vehicleId,
    p_method: i.method,
    p_checklist: i.checklist,
    p_location: i.location,
    p_notes: i.notes,
    p_inspected_at: i.inspectedAt,
    p_next_due: i.nextDue ?? null,
  });

export const scheduleInspection = (a: { vehicleId: string; scheduledFor: string; location: string; notes: string }) =>
  rpc<VehicleAppointment>('schedule_vehicle_inspection', {
    p_vehicle_id: a.vehicleId,
    p_scheduled_for: a.scheduledFor,
    p_location: a.location,
    p_notes: a.notes,
  });
export const cancelInspection = (a: { id: number; reason: string }) =>
  rpc<VehicleAppointment>('cancel_vehicle_inspection', { p_appointment_id: a.id, p_reason: a.reason });
export const setReinspection = (a: { vehicleId: string; dueOn: string | null; reason: string }) =>
  rpc<Vehicle>('set_vehicle_reinspection', { p_vehicle_id: a.vehicleId, p_due_on: a.dueOn, p_reason: a.reason });

/** Inspector photo or PDF attached to a recorded inspection (dispatch only). */
export async function uploadInspectionEvidence(a: {
  vehicleId: string;
  inspectionId: number;
  file: PickedDocument;
  caption: string;
  onProgress?: ProgressFn;
}) {
  let upload: UploadFile;
  if (a.file.mimeType === 'application/pdf') {
    upload = { uri: a.file.uri, mimeType: 'application/pdf', name: 'evidence.pdf' };
  } else {
    const img = await compressImage(a.file);
    upload = { uri: img.uri, mimeType: 'image/jpeg', name: 'evidence.jpg' };
  }
  const path = `inspections/${a.vehicleId}/${a.inspectionId}/${fileName(upload.mimeType === 'application/pdf' ? 'pdf' : 'jpg')}`;
  await uploadWithProgress(path, upload, a.onProgress);
  return rpc<InspectionEvidence>('add_inspection_evidence', {
    p_inspection_id: a.inspectionId,
    p_storage_path: path,
    p_mime_type: upload.mimeType,
    p_caption: a.caption,
  });
}

export const reviewDocumentRenewal = (vehicleId: string, kind: VehicleDocumentKind, accept: boolean, reason: string) =>
  rpc<VehicleDocument>('review_document_renewal', { p_vehicle_id: vehicleId, p_kind: kind, p_accept: accept, p_reason: reason });
