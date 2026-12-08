import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { qk } from '@/features/query-keys';
import * as svc from '@/services/vehicles';
import type { VehicleDocumentKind, VehicleType } from '@/types/models';

export const useMyVehicle = (collectorId: string) =>
  useQuery({ queryKey: qk.myVehicle(collectorId), queryFn: () => svc.fetchMyVehicle(collectorId), enabled: !!collectorId });

export const useVehicleForReview = (id: string) => useQuery({ queryKey: qk.vehicle(id), queryFn: () => svc.fetchVehicleForReview(id) });
export const useVehicleQueue = () => useQuery({ queryKey: qk.vehicleQueue, queryFn: svc.fetchVehicleQueue });
export const useVehicleEvents = (id: string | undefined) =>
  useQuery({ queryKey: qk.vehicleEvents(id ?? ''), queryFn: () => svc.fetchVehicleEvents(id!), enabled: !!id });
export const useVehicleInspections = (id: string) =>
  useQuery({ queryKey: qk.vehicleInspections(id), queryFn: () => svc.fetchVehicleInspections(id) });

export const useVehicleAppointments = (id: string | undefined) =>
  useQuery({ queryKey: qk.vehicleAppointments(id ?? ''), queryFn: () => svc.fetchVehicleAppointments(id!), enabled: !!id });
export const useDocumentHistory = (id: string | undefined) =>
  useQuery({ queryKey: qk.documentHistory(id ?? ''), queryFn: () => svc.fetchDocumentHistory(id!), enabled: !!id });

export const useVehicleUrls = (paths: string[]) =>
  useQuery({
    queryKey: qk.vehicleUrls(paths),
    queryFn: () => svc.signedVehicleUrls(paths),
    enabled: paths.length > 0,
    staleTime: 50 * 60 * 1000,
  });

/** Every verification change can affect the collector's ability to operate, so refresh both areas. */
function useVehicleMutation<TArgs, TResult>(fn: (a: TArgs) => Promise<TResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSettled: () => {
      for (const key of [qk.vehicles, ['collector-profile'], qk.collectors, qk.available, qk.jobs, qk.notifications]) {
        qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

// Collector
export const useStartVehicleApplication = () => useVehicleMutation((t: VehicleType) => svc.startVehicleApplication(t));
export const useSaveVehicleDetails = () => useVehicleMutation(svc.saveVehicleDetails);
export const useSubmitVehicle = () => useVehicleMutation(svc.submitVehicleApplication);
export const useUploadVehiclePhoto = () => useVehicleMutation(svc.uploadVehiclePhoto);
export const useUploadVehicleDocument = () => useVehicleMutation(svc.uploadVehicleDocument);
export const useUpdateServiceArea = () => useVehicleMutation(svc.updateServiceArea);
export const useComplianceCheck = () => useVehicleMutation(svc.runComplianceChecks);

// Dispatch
export const useStartReview = () => useVehicleMutation(svc.startVehicleReview);
export const useRequestInfo = () => useVehicleMutation((a: { id: string; reason: string }) => svc.requestVehicleInfo(a.id, a.reason));
export const useApproveVehicle = () => useVehicleMutation((a: { id: string; note: string }) => svc.approveVehicle(a.id, a.note));
export const useRejectVehicle = () => useVehicleMutation((a: { id: string; reason: string }) => svc.rejectVehicle(a.id, a.reason));
export const useSuspendVehicle = () => useVehicleMutation((a: { id: string; reason: string }) => svc.suspendVehicle(a.id, a.reason));
export const useReinstateVehicle = () => useVehicleMutation((a: { id: string; note: string }) => svc.reinstateVehicle(a.id, a.note));
export const useRevokeVehicle = () => useVehicleMutation((a: { id: string; reason: string }) => svc.revokeVehicle(a.id, a.reason));
export const useSetPhysicalInspection = () =>
  useVehicleMutation((a: { id: string; required: boolean }) => svc.setPhysicalInspection(a.id, a.required));
export const useRecordInspection = () => useVehicleMutation(svc.recordInspection);
export const useScheduleInspection = () => useVehicleMutation(svc.scheduleInspection);
export const useCancelInspection = () => useVehicleMutation(svc.cancelInspection);
export const useSetReinspection = () => useVehicleMutation(svc.setReinspection);
export const useUploadInspectionEvidence = () => useVehicleMutation(svc.uploadInspectionEvidence);
export const useReviewRenewal = () =>
  useVehicleMutation((a: { id: string; kind: VehicleDocumentKind; accept: boolean; reason: string }) =>
    svc.reviewDocumentRenewal(a.id, a.kind, a.accept, a.reason),
  );
