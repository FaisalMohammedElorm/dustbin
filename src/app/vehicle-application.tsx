import { zodResolver } from '@hookform/resolvers/zod';
import { router } from 'expo-router';
import { useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { StyleSheet, View } from 'react-native';
import Animated, { FadeInLeft, FadeInRight } from 'react-native-reanimated';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormTextField } from '@/components/ui/form-fields';
import { Icon } from '@/components/ui/icon';
import { Divider, Notice, Section } from '@/components/ui/layout';
import { ChipGroup } from '@/components/ui/option-card';
import { ToggleRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { SkeletonList } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { StepProgress } from '@/components/ui/step-progress';
import { AppText } from '@/components/ui/text';
import { DOCUMENT_KIND_INFO, VEHICLES } from '@/constants/labels';
import { Motion, Spacing } from '@/constants/theme';
import {
  formatIsoDate,
  isEditable,
  isMotorised,
  missingRequirements,
  normaliseRegistration,
  requiredDocuments,
  requiredPhotos,
} from '@/domain/vehicle';
import { useProfile } from '@/features/auth/auth-provider';
import { requirementLabel } from '@/features/vehicles/requirement-label';
import { useMyVehicle, useSaveVehicleDetails, useSubmitVehicle, useVehicleUrls } from '@/features/vehicles/hooks';
import { DocumentSlot, ExpiryBadge, PhotoSlot } from '@/features/vehicles/upload-slots';
import { notify } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';
import type { VehicleWithFiles } from '@/types/models';
import { vehicleDetailsSchema, vehicleTypes, type VehicleDetailsValues } from '@/validation/schemas';

const STEPS = ['Vehicle details', 'Photos', 'Documents', 'Review & submit'];

/** Step-by-step vehicle application for collectors. Files upload as they are added. */
export default function VehicleApplication() {
  const profile = useProfile();
  const vehicle = useMyVehicle(profile.id);

  if (vehicle.isPending) {
    return (
      <Screen edges={['bottom']}>
        <SkeletonList count={3} />
      </Screen>
    );
  }
  if (vehicle.isError) return <ErrorState error={vehicle.error} onRetry={vehicle.refetch} />;
  if (!vehicle.data) {
    return (
      <Screen edges={['bottom']}>
        <EmptyState icon="truck-alert-outline" title="No application found" actionLabel="Go back" onAction={() => router.back()} />
      </Screen>
    );
  }
  if (!isEditable(vehicle.data.status)) {
    return (
      <Screen edges={['bottom']}>
        <EmptyState
          icon="lock-outline"
          title="Application locked"
          message="This application has been submitted and can’t be edited while DustBin reviews it."
          actionLabel="Back to verification"
          onAction={() => router.back()}
        />
      </Screen>
    );
  }
  return <Wizard vehicle={vehicle.data} collectorId={profile.id} />;
}

function Wizard({ vehicle, collectorId }: { vehicle: VehicleWithFiles; collectorId: string }) {
  const save = useSaveVehicleDetails();
  const submit = useSubmitVehicle();
  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [flagged, setFlagged] = useState(false);
  const [declared, setDeclared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paths = [...vehicle.photos.map((p) => p.storage_path), ...vehicle.documents.map((d) => d.storage_path)];
  const urls = useVehicleUrls(paths);

  const { control, handleSubmit, formState } = useForm<VehicleDetailsValues>({
    resolver: zodResolver(vehicleDetailsSchema),
    mode: 'onTouched',
    defaultValues: {
      vehicleType: vehicle.vehicle_type,
      make: vehicle.make ?? '',
      model: vehicle.model ?? '',
      registrationNumber: vehicle.registration_number ?? '',
      year: vehicle.year_of_manufacture ? String(vehicle.year_of_manufacture) : '',
      colour: vehicle.colour ?? '',
    },
  });
  const vehicleType = useWatch({ control, name: 'vehicleType' });
  const missing = missingRequirements(vehicle);
  const photoKinds = requiredPhotos(vehicle.vehicle_type);
  const docKinds = requiredDocuments(vehicle.vehicle_type);
  const missingPhotos = missing.filter((m) => m.kind === 'photo');
  const missingDocs = missing.filter((m) => m.kind === 'document' || m.kind === 'expired');

  const goTo = (next: number) => {
    setError(null);
    setFlagged(false);
    setDirection(next > step ? 1 : -1);
    setStep(next);
  };

  const saveDetails = handleSubmit(async (v) => {
    setError(null);
    try {
      if (formState.isDirty || missing.some((m) => m.kind === 'detail')) {
        await save.mutateAsync({
          vehicleId: vehicle.id,
          vehicleType: v.vehicleType,
          make: v.make.trim(),
          model: v.model.trim(),
          registrationNumber: normaliseRegistration(v.registrationNumber),
          year: Number(v.year),
          colour: v.colour.trim(),
        });
      }
      goTo(1);
    } catch (e) {
      setError(errorMessage(e));
    }
  });

  function next() {
    if (step === 0) return saveDetails();
    if (step === 1 && missingPhotos.length) {
      setFlagged(true);
      return setError(`Add the remaining ${missingPhotos.length} photo${missingPhotos.length === 1 ? '' : 's'} to continue.`);
    }
    if (step === 2 && missingDocs.length) {
      setFlagged(true);
      return setError('Upload every required document with a valid expiry date to continue.');
    }
    goTo(step + 1);
  }

  async function onSubmit() {
    setError(null);
    if (missing.length) return setError('Your application is incomplete. Check the items listed above.');
    if (!declared) return setError('Confirm the declaration to submit.');
    try {
      await submit.mutateAsync(vehicle.id);
      notify('Application submitted', 'DustBin will review your vehicle. We’ll notify you of the outcome.');
      router.dismissTo('/vehicle-verification');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const Entering = direction === 1 ? FadeInRight : FadeInLeft;
  const last = step === STEPS.length - 1;

  return (
    <Screen
      edges={['bottom']}
      footer={
        <View style={styles.footer}>
          {step > 0 ? <Button title="Back" variant="outline" onPress={() => goTo(step - 1)} style={styles.back} disabled={submit.isPending} /> : null}
          {last ? (
            <Button title="Submit for verification" icon="shield-check-outline" onPress={onSubmit} loading={submit.isPending} style={styles.flex} />
          ) : (
            <Button title="Continue" iconRight="arrow-right" onPress={next} loading={save.isPending} style={styles.flex} />
          )}
        </View>
      }>
      <StepProgress steps={STEPS} current={step} />

      {vehicle.status_reason && (vehicle.status === 'info_required' || vehicle.status === 'rejected') && step === 0 ? (
        <Notice tone={vehicle.status === 'rejected' ? 'danger' : 'warning'} icon="message-alert-outline">
          <AppText variant="label">{vehicle.status === 'rejected' ? 'Why it was not approved' : 'What DustBin needs'}</AppText>
          <AppText variant="caption" color="text">
            {vehicle.status_reason}
          </AppText>
        </Notice>
      ) : null}

      <Animated.View key={step} entering={Entering.duration(Motion.base)} style={styles.step}>
        {step === 0 ? (
          <>
            <Section title="Vehicle type">
              <Controller
                control={control}
                name="vehicleType"
                render={({ field }) => (
                  <ChipGroup
                    value={field.value}
                    onChange={field.onChange}
                    options={vehicleTypes.map((t) => ({ value: t, label: VEHICLES[t].label, icon: VEHICLES[t].icon }))}
                  />
                )}
              />
            </Section>
            <View style={styles.pair}>
              <View style={styles.half}>
                <FormTextField control={control} name="make" label="Make" placeholder="e.g. Apsonic" autoCapitalize="words" maxLength={60} />
              </View>
              <View style={styles.half}>
                <FormTextField control={control} name="model" label="Model" placeholder="e.g. Cargo 200" autoCapitalize="words" maxLength={60} />
              </View>
            </View>
            <FormTextField
              control={control}
              name="registrationNumber"
              label={isMotorised(vehicleType) ? 'Registration number' : 'Registration number (if any)'}
              placeholder="e.g. GR 1234-24"
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={20}
            />
            <View style={styles.pair}>
              <View style={styles.half}>
                <FormTextField control={control} name="year" label="Year of manufacture" placeholder="e.g. 2021" keyboardType="number-pad" maxLength={4} />
              </View>
              <View style={styles.half}>
                <FormTextField control={control} name="colour" label="Colour" placeholder="e.g. Blue" autoCapitalize="words" maxLength={40} />
              </View>
            </View>
            {vehicleType !== vehicle.vehicle_type ? (
              <Notice tone="warning" icon="information-outline">
                Changing the vehicle type changes the photos and documents you need to provide.
              </Notice>
            ) : null}
          </>
        ) : null}

        {step === 1 ? (
          <>
            <Notice icon="camera-outline">
              Take clear, recent photos in daylight. Show the whole vehicle in each side view, and make sure the number plate is readable.
            </Notice>
            {photoKinds.map((kind) => {
              const photo = vehicle.photos.find((p) => p.kind === kind);
              return (
                <PhotoSlot
                  key={kind}
                  kind={kind}
                  photo={photo}
                  url={photo ? urls.data?.[photo.storage_path] : undefined}
                  editable
                  collectorId={collectorId}
                  vehicleId={vehicle.id}
                  flagged={flagged}
                />
              );
            })}
          </>
        ) : null}

        {step === 2 ? (
          docKinds.length === 0 ? (
            <EmptyState icon="file-check-outline" title="No documents needed" message="Registration, insurance and roadworthiness certificates apply to motorised vehicles only." />
          ) : (
            <>
              <Notice icon="file-document-outline">
                Upload a clear photo or PDF of each document. Insurance and roadworthiness certificates must be valid; enter the expiry date exactly as printed.
              </Notice>
              {docKinds.map((kind) => (
                <DocumentSlot
                  key={kind}
                  kind={kind}
                  doc={vehicle.documents.find((d) => d.kind === kind)}
                  urls={urls.data ?? {}}
                  mode="edit"
                  required
                  collectorId={collectorId}
                  vehicleId={vehicle.id}
                  flagged={flagged}
                />
              ))}
            </>
          )
        ) : null}

        {step === 3 ? (
          <>
            <Card>
              <ReviewRow label="Vehicle" value={`${vehicle.make ?? '—'} ${vehicle.model ?? ''}`.trim()} detail={`${VEHICLES[vehicle.vehicle_type].label} · ${vehicle.colour ?? '—'} · ${vehicle.year_of_manufacture ?? '—'}`} onEdit={() => goTo(0)} />
              <Divider />
              <ReviewRow label="Registration number" value={vehicle.registration_number ?? 'Not applicable'} onEdit={() => goTo(0)} />
              <Divider />
              <ReviewRow label="Photos" value={`${photoKinds.length - missingPhotos.length} of ${photoKinds.length} added`} onEdit={() => goTo(1)} />
              {docKinds.length ? (
                <>
                  <Divider />
                  <View style={styles.reviewDocs}>
                    <View style={styles.reviewHead}>
                      <AppText variant="caption">Documents</AppText>
                      <Button title="Edit" variant="ghost" size="sm" onPress={() => goTo(2)} />
                    </View>
                    {docKinds.map((kind) => {
                      const d = vehicle.documents.find((x) => x.kind === kind);
                      return (
                        <View key={kind} style={styles.docLine}>
                          <Icon name={d ? 'check-circle' : 'alert-circle-outline'} size={18} color={d ? 'success' : 'danger'} />
                          <AppText variant="body" style={styles.flex}>
                            {DOCUMENT_KIND_INFO[kind].label}
                          </AppText>
                          {d?.expires_on ? <ExpiryBadge expiresOn={d.expires_on} /> : d ? null : <AppText variant="caption" color="danger">Missing</AppText>}
                        </View>
                      );
                    })}
                  </View>
                </>
              ) : null}
            </Card>

            {missing.length ? (
              <Notice tone="danger" icon="alert-circle-outline">
                <AppText variant="label">Still needed before you can submit</AppText>
                {missing.map((m) => (
                  <AppText key={JSON.stringify(m)} variant="caption" color="text">
                    • {requirementLabel(m)}
                  </AppText>
                ))}
              </Notice>
            ) : (
              <Notice tone="success" icon="check-decagram-outline">
                Everything is ready. DustBin will review your photos and documents and may arrange a physical inspection.
              </Notice>
            )}

            <Card>
              <ToggleRow
                label="I confirm these details are accurate"
                detail="The photos show my vehicle as it is today, the documents are genuine and valid, and I will tell DustBin if the vehicle changes."
                value={declared}
                onChange={setDeclared}
              />
            </Card>
            {vehicle.documents.some((d) => d.expires_on) ? (
              <AppText variant="caption">
                Earliest expiry: {formatIsoDate(vehicle.documents.map((d) => d.expires_on).filter((x): x is string => !!x).sort()[0])}. We’ll remind you 30 and 7 days before.
              </AppText>
            ) : null}
          </>
        ) : null}
      </Animated.View>

      {error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {error}
        </Notice>
      ) : null}
    </Screen>
  );
}

function ReviewRow({ label, value, detail, onEdit }: { label: string; value: string; detail?: string; onEdit: () => void }) {
  return (
    <View style={styles.reviewRow}>
      <View style={styles.flex}>
        <AppText variant="caption">{label}</AppText>
        <AppText variant="bodyStrong">{value}</AppText>
        {detail ? <AppText variant="caption">{detail}</AppText> : null}
      </View>
      <Button title="Edit" variant="ghost" size="sm" onPress={onEdit} accessibilityHint={`Edit ${label.toLowerCase()}`} />
    </View>
  );
}

const styles = StyleSheet.create({
  footer: { flexDirection: 'row', gap: Spacing.two + 4 },
  back: { minWidth: 100 },
  flex: { flex: 1, gap: 2 },
  step: { gap: Spacing.three },
  pair: { flexDirection: 'row', gap: Spacing.three, flexWrap: 'wrap' },
  half: { flexGrow: 1, flexBasis: 150 },
  reviewRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.one },
  reviewDocs: { gap: Spacing.two },
  reviewHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  docLine: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
});
