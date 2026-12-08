import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { BottomSheet } from '@/components/ui/bottom-sheet';
import { Button } from '@/components/ui/button';
import { Notice, Section } from '@/components/ui/layout';
import { OptionCard } from '@/components/ui/option-card';
import { Screen } from '@/components/ui/screen';
import { SkeletonList } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { AppText } from '@/components/ui/text';
import { VEHICLES } from '@/constants/labels';
import { Spacing } from '@/constants/theme';
import { canRenewDocuments, expiryState, isEditable, requiredDocuments, requiredPhotos } from '@/domain/vehicle';
import { useProfile } from '@/features/auth/auth-provider';
import { useComplianceCheck, useMyVehicle, useStartVehicleApplication, useVehicleUrls } from '@/features/vehicles/hooks';
import { DocumentHistoryList, UpcomingInspection } from '@/features/vehicles/inspection-admin';
import { DocumentSlot, PhotoSlot } from '@/features/vehicles/upload-slots';
import { VehicleDetailsCard, VehicleHistory, VehicleStatusHero } from '@/features/vehicles/vehicle-sections';
import { confirm, notify } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';
import type { VehicleType } from '@/types/models';
import { vehicleTypes } from '@/validation/schemas';

/** Collector's vehicle verification hub: status, reasons, files, renewals and history. */
export default function VehicleVerification() {
  const profile = useProfile();
  const vehicle = useMyVehicle(profile.id);
  const compliance = useComplianceCheck();
  const [choosingType, setChoosingType] = useState<'new' | 'replace' | null>(null);
  const v = vehicle.data;
  const paths = v ? [...v.photos.map((p) => p.storage_path), ...v.documents.flatMap((d) => [d.storage_path, d.pending_storage_path ?? ''])].filter(Boolean) : [];
  const urls = useVehicleUrls(paths);

  // Apply expiry rules to this collector's vehicle when they open the screen.
  const { mutate: runCompliance } = compliance;
  useEffect(() => {
    runCompliance(undefined, { onError: () => undefined });
  }, [runCompliance]);

  if (vehicle.isPending) {
    return (
      <Screen edges={['bottom']}>
        <SkeletonList count={3} />
      </Screen>
    );
  }
  if (vehicle.isError) return <ErrorState error={vehicle.error} onRetry={vehicle.refetch} />;

  if (!v) {
    return (
      <Screen edges={['bottom']}>
        <EmptyState
          icon="truck-check-outline"
          title="Register your vehicle"
          message="DustBin verifies every collector vehicle before it can be used for pickups."
          actionLabel="Start verification"
          onAction={() => setChoosingType('new')}
        />
        <VehicleTypeSheet mode={choosingType} onClose={() => setChoosingType(null)} />
      </Screen>
    );
  }

  const editable = isEditable(v.status);
  const docMode = canRenewDocuments(v.status) ? 'renew' : 'readonly';
  const expiring = v.documents.filter((d) => expiryState(d.expires_on) === 'expiring' && !d.pending_storage_path);

  async function replace() {
    const ok = await confirm(
      'Change your vehicle?',
      v!.status === 'approved'
        ? 'You will go offline and can’t accept jobs until DustBin verifies the new vehicle. Jobs you have accepted but not started will return to the queue.'
        : 'Your current application will be withdrawn and you will start a new one.',
      'Start new application',
      true,
    );
    if (ok) setChoosingType('replace');
  }

  return (
    <Screen edges={['bottom']} refreshing={vehicle.isRefetching} onRefresh={vehicle.refetch}
      footer={
        editable ? (
          <Button
            title={v.status === 'not_submitted' ? 'Continue application' : 'Update and resubmit'}
            icon="arrow-right-circle-outline"
            onPress={() => router.push('/vehicle-application')}
          />
        ) : undefined
      }>
      <VehicleStatusHero vehicle={v} />
      <UpcomingInspection vehicle={v} />

      {v.status_reason && ['info_required', 'rejected', 'suspended', 'expired'].includes(v.status) ? (
        <Notice tone={v.status === 'info_required' ? 'warning' : 'danger'} icon="message-alert-outline">
          <AppText variant="label">{v.status === 'info_required' ? 'What DustBin needs' : 'Reason'}</AppText>
          <AppText variant="caption" color="text">
            {v.status_reason}
          </AppText>
        </Notice>
      ) : null}

      {v.status === 'pending_verification' || v.status === 'under_review' ? (
        <Notice icon="lock-outline">Your application is locked while DustBin reviews it. We’ll notify you of the outcome.</Notice>
      ) : null}
      {v.status === 'suspended' ? (
        <Button title="Contact support" variant="outline" icon="lifebuoy" onPress={() => router.push('/help')} />
      ) : null}
      {expiring.length > 0 ? (
        <Notice tone="warning" icon="calendar-alert">
          {`${expiring.length === 1 ? 'A document expires' : `${expiring.length} documents expire`} within 30 days. Upload the renewed document below to keep receiving jobs.`}
        </Notice>
      ) : null}

      <Section title="Vehicle">
        <VehicleDetailsCard vehicle={v} />
      </Section>

      <Section title={`Photos (${v.photos.length}/${requiredPhotos(v.vehicle_type).length})`}>
        {requiredPhotos(v.vehicle_type).map((kind) => {
          const photo = v.photos.find((p) => p.kind === kind);
          return (
            <PhotoSlot
              key={kind}
              kind={kind}
              photo={photo}
              url={photo ? urls.data?.[photo.storage_path] : undefined}
              editable={false}
              collectorId={profile.id}
              vehicleId={v.id}
            />
          );
        })}
      </Section>

      {requiredDocuments(v.vehicle_type).length > 0 ? (
        <Section title="Documents">
          {requiredDocuments(v.vehicle_type).map((kind) => (
            <DocumentSlot
              key={kind}
              kind={kind}
              doc={v.documents.find((d) => d.kind === kind)}
              urls={urls.data ?? {}}
              mode={docMode}
              required
              collectorId={profile.id}
              vehicleId={v.id}
            />
          ))}
        </Section>
      ) : null}

      <DocumentHistoryList vehicleId={v.id} />
      <VehicleHistory vehicleId={v.id} />

      {v.status !== 'not_submitted' ? (
        <View style={styles.replace}>
          <AppText variant="caption" align="center">
            Changed or replaced your vehicle? A new vehicle must be verified before you can use it.
          </AppText>
          <Button title="Register a different vehicle" variant="ghost" icon="swap-horizontal" onPress={replace} />
        </View>
      ) : null}

      <VehicleTypeSheet mode={choosingType} onClose={() => setChoosingType(null)} />
    </Screen>
  );
}

function VehicleTypeSheet({ mode, onClose }: { mode: 'new' | 'replace' | null; onClose: () => void }) {
  const start = useStartVehicleApplication();
  const [type, setType] = useState<VehicleType | null>(null);

  async function submit() {
    if (!type) return;
    try {
      await start.mutateAsync(type);
      onClose();
      router.push('/vehicle-application');
    } catch (e) {
      notify('Could not start the application', errorMessage(e));
    }
  }

  return (
    <BottomSheet visible={!!mode} onClose={onClose} title="Which vehicle will you use?">
      <View style={styles.types}>
        {vehicleTypes.map((t) => (
          <OptionCard key={t} compact icon={VEHICLES[t].icon} title={VEHICLES[t].label} selected={type === t} onPress={() => setType(t)} />
        ))}
      </View>
      <Button title="Continue" onPress={submit} loading={start.isPending} disabled={!type} />
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  replace: { gap: Spacing.one, alignItems: 'center', marginTop: Spacing.two },
  types: { gap: Spacing.two },
});
