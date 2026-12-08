import { zodResolver } from '@hookform/resolvers/zod';
import { router } from 'expo-router';
import { useState } from 'react';
import { useForm } from 'react-hook-form';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormTextField } from '@/components/ui/form-fields';
import { Notice } from '@/components/ui/layout';
import { MenuRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { SkeletonList } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { VEHICLE_STATUS, VEHICLES } from '@/constants/labels';
import { useProfile } from '@/features/auth/auth-provider';
import { useCollectorProfile } from '@/features/collector/hooks';
import { useMyVehicle, useUpdateServiceArea } from '@/features/vehicles/hooks';
import { errorMessage } from '@/lib/format';
import type { CollectorProfile } from '@/types/models';
import { serviceAreaSchema, type ServiceAreaValues } from '@/validation/schemas';

/** Service area editor. Vehicle changes go through Vehicle verification. */
export default function CollectorDetails() {
  const profile = useProfile();
  const collector = useCollectorProfile(profile.id);

  if (collector.isPending) {
    return (
      <Screen edges={['bottom']}>
        <SkeletonList count={1} />
      </Screen>
    );
  }
  if (collector.isError || !collector.data) return <ErrorState error={collector.error ?? 'Collector profile not found'} onRetry={collector.refetch} />;
  return <DetailsForm current={collector.data} collectorId={profile.id} />;
}

function DetailsForm({ current, collectorId }: { current: CollectorProfile; collectorId: string }) {
  const update = useUpdateServiceArea();
  const vehicle = useMyVehicle(collectorId);
  const [error, setError] = useState<string | null>(null);
  const { control, handleSubmit, formState } = useForm<ServiceAreaValues>({
    resolver: zodResolver(serviceAreaSchema),
    defaultValues: { serviceArea: current.service_area ?? '' },
  });

  const onSubmit = handleSubmit(async (v) => {
    setError(null);
    try {
      await update.mutateAsync(v.serviceArea);
      router.back();
    } catch (e) {
      setError(errorMessage(e));
    }
  });

  const v = vehicle.data;
  return (
    <Screen edges={['bottom']} footer={<Button title="Save" onPress={onSubmit} loading={update.isPending} disabled={!formState.isDirty} />}>
      <FormTextField control={control} name="serviceArea" label="Usual service area" placeholder="e.g. Kasoa New Market, Millennium City" />
      <Card>
        <MenuRow
          icon={v ? VEHICLES[v.vehicle_type].icon : 'truck-check-outline'}
          label="Vehicle"
          detail={v ? `${VEHICLES[v.vehicle_type].label}${v.registration_number ? ` · ${v.registration_number}` : ''} · ${VEHICLE_STATUS[v.status].label}` : 'Not registered'}
          onPress={() => router.push('/vehicle-verification')}
        />
      </Card>
      <Notice icon="shield-car">To change or replace your vehicle, use Vehicle verification. A new vehicle must be verified before you can use it.</Notice>
      {error ? <Notice tone="danger">{error}</Notice> : null}
    </Screen>
  );
}
