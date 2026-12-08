import { Image } from 'expo-image';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';

import { Badge } from '@/components/ui/badge';
import { BottomSheet } from '@/components/ui/bottom-sheet';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible } from '@/components/ui/collapsible';
import { Icon } from '@/components/ui/icon';
import { Divider, InfoRow, Notice, Section } from '@/components/ui/layout';
import { ChipGroup } from '@/components/ui/option-card';
import { Avatar, ToggleRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { SkeletonList } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { AppText } from '@/components/ui/text';
import { TextField } from '@/components/ui/text-field';
import { CHECKLIST_INFO, COLLECTOR_STATUS, DOCUMENT_KIND_INFO, INSPECTION_METHOD, PHOTO_KIND_INFO } from '@/constants/labels';
import { Radius, Spacing } from '@/constants/theme';
import { formatGhanaPhone, telUrl } from '@/domain/phone';
import { CHECKLIST_ITEMS, formatIsoDate, missingRequirements, parseDisplayDate, requiredDocuments, requiredPhotos, type ChecklistItem } from '@/domain/vehicle';
import {
  useApproveVehicle,
  useRecordInspection,
  useReinstateVehicle,
  useRejectVehicle,
  useRequestInfo,
  useReviewRenewal,
  useRevokeVehicle,
  useSetPhysicalInspection,
  useStartReview,
  useSuspendVehicle,
  useVehicleForReview,
  useVehicleInspections,
  useVehicleUrls,
} from '@/features/vehicles/hooks';
import { ImagePreview } from '@/features/vehicles/image-preview';
import { DocumentHistoryList, InspectionBookings, InspectionEvidence, ReinspectionCard } from '@/features/vehicles/inspection-admin';
import { requirementLabel } from '@/features/vehicles/requirement-label';
import { ExpiryBadge, openStoredFile } from '@/features/vehicles/upload-slots';
import { VehicleDetailsCard, VehicleHistory, VehicleStatusBadge, vehicleTitle } from '@/features/vehicles/vehicle-sections';
import { useTheme } from '@/hooks/use-theme';
import { confirm, notify } from '@/lib/dialogs';
import { errorMessage, formatDateTime } from '@/lib/format';
import type { InspectionMethod, VehicleDocumentKind, VehicleForReview } from '@/types/models';

type ReasonAction = 'info' | 'reject' | 'suspend' | 'revoke' | 'reinstate' | 'renewal_reject';

const REASON_COPY: Record<ReasonAction, { title: string; label: string; button: string; danger: boolean; presets: string[]; optional?: boolean }> = {
  info: {
    title: 'Request more information',
    label: 'What does the collector need to provide?',
    button: 'Send request',
    danger: false,
    presets: [
      'Retake the number plate photo so every character is readable.',
      'Upload a clearer photo of the waste compartment showing covers or seals.',
      'Upload a current insurance certificate that names this vehicle.',
      'Bring the vehicle for a physical inspection at the DustBin yard.',
    ],
  },
  reject: {
    title: 'Reject this vehicle',
    label: 'Reason for rejection (shown to the collector)',
    button: 'Reject vehicle',
    danger: true,
    presets: [
      'The waste compartment is not sealed and would leak or spill waste.',
      'The vehicle has significant damage and is not roadworthy.',
      'The documents do not match this vehicle.',
      'The vehicle is not suitable for waste collection.',
    ],
  },
  suspend: {
    title: 'Suspend verification',
    label: 'Reason for suspension (shown to the collector)',
    button: 'Suspend',
    danger: true,
    presets: ['Reported spilling waste on the road.', 'Vehicle reported damaged; inspection needed.', 'Safety complaint under investigation.'],
  },
  revoke: {
    title: 'Revoke approval',
    label: 'Reason for revoking (shown to the collector)',
    button: 'Revoke approval',
    danger: true,
    presets: ['Documents found to be invalid.', 'Vehicle no longer meets safety standards.', 'Vehicle replaced without notifying DustBin.'],
  },
  reinstate: {
    title: 'Reinstate vehicle',
    label: 'Note for the audit log (optional)',
    button: 'Reinstate',
    danger: false,
    presets: ['Issue resolved after inspection.'],
    optional: true,
  },
  renewal_reject: {
    title: 'Reject document renewal',
    label: 'Reason (shown to the collector)',
    button: 'Reject renewal',
    danger: true,
    presets: ['The document is unreadable.', 'The document is for a different vehicle.', 'The expiry date entered does not match the document.'],
  },
};

export default function VehicleReview() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const vehicle = useVehicleForReview(id);

  if (vehicle.isPending) {
    return (
      <Screen edges={['bottom']}>
        <SkeletonList count={3} />
      </Screen>
    );
  }
  if (vehicle.isError) return <ErrorState error={vehicle.error} onRetry={vehicle.refetch} />;
  if (!vehicle.data) return <EmptyState icon="truck-remove-outline" title="Vehicle not found" />;
  return <ReviewBody vehicle={vehicle.data} refreshing={vehicle.isRefetching} onRefresh={vehicle.refetch} />;
}

function ReviewBody({ vehicle: v, refreshing, onRefresh }: { vehicle: VehicleForReview; refreshing: boolean; onRefresh: () => void }) {
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const [reasonFor, setReasonFor] = useState<{ action: ReasonAction; kind?: VehicleDocumentKind } | null>(null);
  const paths = [...v.photos.map((p) => p.storage_path), ...v.documents.flatMap((d) => [d.storage_path, d.pending_storage_path ?? ''])].filter(Boolean);
  const urls = useVehicleUrls(paths);
  const start = useStartReview();
  const approve = useApproveVehicle();
  const physical = useSetPhysicalInspection();
  const missing = missingRequirements(v);
  const reviewing = v.status === 'pending_verification' || v.status === 'under_review';

  async function run(fn: () => Promise<unknown>, success: string) {
    try {
      await fn();
      notify(success);
    } catch (e) {
      notify('That didn’t work', errorMessage(e));
    }
  }

  async function onApprove() {
    if (!(await confirm('Approve this vehicle?', 'The collector will be able to go online and accept jobs with this vehicle.', 'Approve'))) return;
    run(() => approve.mutateAsync({ id: v.id, note: '' }), 'Vehicle approved');
  }

  const actions: React.ReactNode[] = [];
  if (v.status === 'pending_verification') {
    actions.push(<Button key="start" title="Start review" icon="magnify-scan" onPress={() => run(() => start.mutateAsync(v.id), 'Review started')} loading={start.isPending} />);
  }
  if (v.status === 'under_review') {
    actions.push(<Button key="approve" title="Approve vehicle" icon="shield-check" onPress={onApprove} loading={approve.isPending} />);
  }
  if (reviewing) {
    actions.push(<Button key="info" title="Request information" variant="outline" icon="message-question-outline" onPress={() => setReasonFor({ action: 'info' })} />);
  }
  if (reviewing || v.status === 'info_required') {
    actions.push(<Button key="reject" title="Reject" variant="danger" icon="close-octagon-outline" onPress={() => setReasonFor({ action: 'reject' })} />);
  }
  if (v.status === 'approved' || v.status === 'expired') {
    actions.push(<Button key="suspend" title="Suspend" variant="danger" icon="pause-octagon-outline" onPress={() => setReasonFor({ action: 'suspend' })} />);
  }
  if (v.status === 'suspended') {
    actions.push(<Button key="reinstate" title="Reinstate" icon="play-circle-outline" onPress={() => setReasonFor({ action: 'reinstate' })} />);
  }
  if (v.status === 'approved' || v.status === 'suspended' || v.status === 'expired') {
    actions.push(<Button key="revoke" title="Revoke approval" variant="danger" icon="shield-off-outline" onPress={() => setReasonFor({ action: 'revoke' })} />);
  }

  const left = (
    <>
      <CollectorCard vehicle={v} />
      {v.status_reason ? (
        <Notice tone={v.status === 'info_required' ? 'warning' : 'danger'} icon="message-alert-outline">
          <AppText variant="label">Latest reason sent to the collector</AppText>
          <AppText variant="caption" color="text">
            {v.status_reason}
          </AppText>
        </Notice>
      ) : null}
      {missing.length && v.status !== 'not_submitted' ? (
        <Notice tone="danger" icon="alert-circle-outline">
          <AppText variant="label">Missing or expired</AppText>
          <AppText variant="caption" color="text">
            {missing.map(requirementLabel).join(', ')}
          </AppText>
        </Notice>
      ) : null}
      <Section title="Vehicle">
        <VehicleDetailsCard vehicle={v} />
      </Section>
      <PhotoGrid vehicle={v} urls={urls.data ?? {}} />
      <DocumentsReview vehicle={v} urls={urls.data ?? {}} onRejectRenewal={(kind) => setReasonFor({ action: 'renewal_reject', kind })} />
      <DocumentHistoryList vehicleId={v.id} />
    </>
  );
  const right = (
    <>
      {reviewing || v.status === 'info_required' ? (
        <Card>
          <ToggleRow
            label="Physical inspection required"
            detail="Require an in-person inspection when condition or safety can’t be judged from photos and documents."
            value={v.physical_inspection_required}
            onChange={(next) => run(() => physical.mutateAsync({ id: v.id, required: next }), next ? 'Physical inspection required' : 'Physical inspection waived')}
            disabled={physical.isPending}
          />
        </Card>
      ) : null}
      <InspectionBookings vehicle={v} />
      {reviewing || v.status === 'approved' || v.status === 'suspended' ? (
        <InspectionForm vehicleId={v.id} physicalRequired={v.physical_inspection_required} periodic={!reviewing} />
      ) : null}
      <InspectionList vehicleId={v.id} submittedAt={v.submitted_at} />
      <ReinspectionCard vehicle={v} />
      {actions.length ? (
        <Section title="Decision">
          <View style={styles.actions}>{actions}</View>
          {v.status === 'under_review' ? (
            <AppText variant="caption">
              Approval needs a passed checklist for this submission{v.physical_inspection_required ? ' and a passed physical inspection' : ''}, and every document must be valid.
            </AppText>
          ) : null}
        </Section>
      ) : null}
      <VehicleHistory vehicleId={v.id} initiallyOpen={wide} />
    </>
  );

  return (
    <Screen edges={['bottom']} refreshing={refreshing} onRefresh={onRefresh} contentStyle={styles.wide}>
      {wide ? (
        <View style={styles.columns}>
          <View style={styles.column}>{left}</View>
          <View style={styles.column}>{right}</View>
        </View>
      ) : (
        <>
          {left}
          {right}
        </>
      )}
      <ReasonSheet vehicleId={v.id} target={reasonFor} onClose={() => setReasonFor(null)} />
    </Screen>
  );
}

function CollectorCard({ vehicle: v }: { vehicle: VehicleForReview }) {
  const c = v.collector;
  const account = c?.collector_profile;
  return (
    <Card>
      <View style={styles.row}>
        <Avatar name={c?.full_name ?? '?'} size={52} />
        <View style={styles.flex}>
          <AppText variant="heading">{c?.full_name ?? 'Unknown collector'}</AppText>
          <AppText variant="caption">{vehicleTitle(v)}</AppText>
          {c ? <AppText variant="caption">{formatGhanaPhone(c.phone)}</AppText> : null}
        </View>
        {c ? <Button title="Call" size="sm" variant="outline" icon="phone-outline" onPress={() => Linking.openURL(telUrl(c.phone))} /> : null}
      </View>
      <View style={styles.badges}>
        <VehicleStatusBadge status={v.status} />
        {account ? <Badge label={`Account: ${COLLECTOR_STATUS[account.status].label}`} tone={COLLECTOR_STATUS[account.status].tone} /> : null}
        {account?.is_available ? <Badge label="Online" tone="success" /> : null}
      </View>
      <Divider />
      <InfoRow icon="calendar-arrow-right" label="Submitted" value={v.submitted_at ? formatDateTime(v.submitted_at) : 'Not yet submitted'} />
      {v.approved_at ? <InfoRow icon="shield-check-outline" label="Approved" value={formatDateTime(v.approved_at)} /> : null}
      {account?.service_area ? <InfoRow icon="map-marker-radius-outline" label="Service area" value={account.service_area} /> : null}
    </Card>
  );
}

function PhotoGrid({ vehicle: v, urls }: { vehicle: VehicleForReview; urls: Record<string, string> }) {
  const theme = useTheme();
  const [preview, setPreview] = useState<{ uri: string; title: string } | null>(null);
  const kinds = requiredPhotos(v.vehicle_type);
  return (
    <Section title={`Photos (${v.photos.length}/${kinds.length})`}>
      <View style={styles.photoGrid}>
        {kinds.map((kind) => {
          const p = v.photos.find((x) => x.kind === kind);
          const uri = p ? urls[p.storage_path] : undefined;
          return (
            <Pressable
              key={kind}
              style={styles.photoCell}
              disabled={!uri}
              onPress={() => uri && setPreview({ uri, title: PHOTO_KIND_INFO[kind].label })}
              accessibilityRole="imagebutton"
              accessibilityLabel={`${PHOTO_KIND_INFO[kind].label}${p ? '' : ', missing'}`}>
              {uri ? (
                <Image source={{ uri }} style={styles.photo} contentFit="cover" transition={150} />
              ) : (
                <View style={[styles.photo, styles.photoMissing, { backgroundColor: theme.surfaceAlt, borderColor: p ? theme.border : theme.danger }]}>
                  <Icon name={p ? 'image-outline' : 'image-off-outline'} size={28} color={p ? 'textMuted' : 'danger'} />
                </View>
              )}
              <AppText variant="caption" numberOfLines={1}>
                {PHOTO_KIND_INFO[kind].label}
              </AppText>
              {p ? <AppText variant="caption">{formatDateTime(p.uploaded_at)}</AppText> : <AppText variant="caption" color="danger">Missing</AppText>}
            </Pressable>
          );
        })}
      </View>
      <ImagePreview uri={preview?.uri ?? null} title={preview?.title ?? ''} onClose={() => setPreview(null)} />
    </Section>
  );
}

function DocumentsReview({
  vehicle: v,
  urls,
  onRejectRenewal,
}: {
  vehicle: VehicleForReview;
  urls: Record<string, string>;
  onRejectRenewal: (kind: VehicleDocumentKind) => void;
}) {
  const review = useReviewRenewal();
  const [preview, setPreview] = useState<{ uri: string; title: string } | null>(null);
  const kinds = requiredDocuments(v.vehicle_type);
  if (!kinds.length) return null;

  async function accept(kind: VehicleDocumentKind) {
    if (!(await confirm('Accept this renewal?', 'The renewed document replaces the current one and its new expiry date applies.', 'Accept'))) return;
    try {
      await review.mutateAsync({ id: v.id, kind, accept: true, reason: '' });
      notify('Renewal accepted');
    } catch (e) {
      notify('That didn’t work', errorMessage(e));
    }
  }

  return (
    <Section title="Documents">
      {kinds.map((kind) => {
        const d = v.documents.find((x) => x.kind === kind);
        const info = DOCUMENT_KIND_INFO[kind];
        const url = d ? urls[d.storage_path] : undefined;
        const pendingUrl = d?.pending_storage_path ? urls[d.pending_storage_path] : undefined;
        return (
          <Card key={kind}>
            <View style={styles.row}>
              <Icon name={d?.mime_type === 'application/pdf' ? 'file-pdf-box' : info.icon} size={28} color={d ? 'primary' : 'danger'} />
              <View style={styles.flex}>
                <AppText variant="bodyStrong">{info.label}</AppText>
                {d ? (
                  <AppText variant="caption">
                    {d.document_number ? `No. ${d.document_number} · ` : ''}uploaded {formatDateTime(d.uploaded_at)}
                  </AppText>
                ) : (
                  <AppText variant="caption" color="danger">
                    Not uploaded
                  </AppText>
                )}
              </View>
              {d && url ? (
                <Button
                  title="Open"
                  size="sm"
                  variant="outline"
                  icon="eye-outline"
                  onPress={() => openStoredFile(url, d.mime_type, (u) => setPreview({ uri: u, title: info.label }))}
                />
              ) : null}
            </View>
            {d?.expires_on ? <ExpiryBadge expiresOn={d.expires_on} /> : null}
            {d?.pending_storage_path ? (
              <View style={styles.renewal}>
                <Notice tone="warning" icon="file-replace-outline">
                  {`Renewal awaiting review${d.pending_expires_on ? ` · new expiry ${formatIsoDate(d.pending_expires_on)}` : ''}${d.pending_document_number ? ` · No. ${d.pending_document_number}` : ''}`}
                </Notice>
                <View style={styles.actionsRow}>
                  {pendingUrl ? (
                    <Button
                      title="Open renewal"
                      size="sm"
                      variant="outline"
                      icon="eye-outline"
                      onPress={() => openStoredFile(pendingUrl, d.pending_mime_type ?? 'image/jpeg', (u) => setPreview({ uri: u, title: `${info.label} (renewal)` }))}
                      style={styles.flex}
                    />
                  ) : null}
                  <Button title="Accept" size="sm" icon="check" onPress={() => accept(kind)} loading={review.isPending} style={styles.flex} />
                  <Button title="Reject" size="sm" variant="danger" onPress={() => onRejectRenewal(kind)} style={styles.flex} />
                </View>
              </View>
            ) : null}
          </Card>
        );
      })}
      <ImagePreview uri={preview?.uri ?? null} title={preview?.title ?? ''} onClose={() => setPreview(null)} />
    </Section>
  );
}

type Answer = 'pass' | 'fail' | null;

function InspectionForm({ vehicleId, physicalRequired, periodic }: { vehicleId: string; physicalRequired: boolean; periodic: boolean }) {
  const record = useRecordInspection();
  const [method, setMethod] = useState<InspectionMethod>(periodic ? 'physical' : 'remote');
  const [nextDue, setNextDue] = useState('');
  const [answers, setAnswers] = useState<Record<ChecklistItem, Answer>>(
    () => Object.fromEntries(CHECKLIST_ITEMS.map((k) => [k, null])) as Record<ChecklistItem, Answer>,
  );
  const [location, setLocation] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const answered = CHECKLIST_ITEMS.filter((k) => answers[k] !== null).length;
  const failed = CHECKLIST_ITEMS.filter((k) => answers[k] === 'fail');

  async function submit() {
    setError(null);
    if (answered < CHECKLIST_ITEMS.length) return setError('Answer every checklist item.');
    if (method === 'physical' && location.trim().length < 2) return setError('Enter where the physical inspection took place.');
    if (failed.length && notes.trim().length < 5) return setError('Add a note explaining the failed checks.');
    const nextDueIso = nextDue.trim() ? parseDisplayDate(nextDue) : null;
    if (nextDue.trim() && !nextDueIso) return setError('Enter the next re-inspection date as DD/MM/YYYY.');
    if (periodic && failed.length) {
      const ok = await confirm(
        'Record a failed re-inspection?',
        'The vehicle will be suspended and the collector taken offline until it passes.',
        'Record and suspend',
        true,
      );
      if (!ok) return;
    }
    try {
      await record.mutateAsync({
        vehicleId,
        method,
        checklist: Object.fromEntries(CHECKLIST_ITEMS.map((k) => [k, answers[k] === 'pass'])),
        location: location.trim(),
        notes: notes.trim(),
        inspectedAt: null,
        nextDue: nextDueIso,
      });
      setNextDue('');
      setAnswers(Object.fromEntries(CHECKLIST_ITEMS.map((k) => [k, null])) as Record<ChecklistItem, Answer>);
      setNotes('');
      notify(failed.length ? 'Inspection recorded: not passed' : 'Inspection recorded: passed');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Section title={periodic ? 'Re-inspection checklist' : 'Inspection checklist'}>
      <Card>
        <ChipGroup
          value={method}
          onChange={setMethod}
          options={(['remote', 'physical'] as const).map((m) => ({ value: m, label: INSPECTION_METHOD[m].label, icon: INSPECTION_METHOD[m].icon }))}
        />
        {physicalRequired && method === 'remote' ? (
          <Notice tone="info" icon="account-hard-hat-outline">
            A physical inspection is also required before this vehicle can be approved.
          </Notice>
        ) : null}
        {CHECKLIST_ITEMS.map((k) => (
          <View key={k} style={styles.checkItem}>
            <View style={styles.flex}>
              <AppText variant="label">{CHECKLIST_INFO[k].label}</AppText>
              <AppText variant="caption">{CHECKLIST_INFO[k].detail}</AppText>
            </View>
            <ChipGroup
              value={answers[k]}
              onChange={(a) => setAnswers((prev) => ({ ...prev, [k]: a }))}
              options={[
                { value: 'pass', label: 'Pass', icon: 'check' },
                { value: 'fail', label: 'Fail', icon: 'close' },
              ]}
            />
          </View>
        ))}
        {method === 'physical' ? <TextField label="Inspection location" value={location} onChangeText={setLocation} placeholder="e.g. DustBin yard, Kasoa" maxLength={200} /> : null}
        <TextField label={failed.length ? 'Notes (required for failed checks)' : 'Notes (optional)'} value={notes} onChangeText={setNotes} multiline maxLength={1000} />
        <TextField
          label="Next re-inspection (optional)"
          value={nextDue}
          onChangeText={setNextDue}
          placeholder="DD/MM/YYYY"
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          hint="Require a periodic re-inspection by this date. Photos and documents can be attached after recording."
        />
        {failed.length ? (
          <Notice tone="danger" icon="alert-octagon-outline">
            {periodic
              ? `${failed.length} check${failed.length > 1 ? 's' : ''} failed. Recording this suspends the vehicle until it passes a new inspection.`
              : `${failed.length} check${failed.length > 1 ? 's' : ''} failed. A vehicle that fails any check cannot be approved; request information or reject it.`}
          </Notice>
        ) : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <Button
          title={`Record inspection (${answered}/${CHECKLIST_ITEMS.length})`}
          icon="clipboard-check-outline"
          onPress={submit}
          loading={record.isPending}
          disabled={answered < CHECKLIST_ITEMS.length}
        />
      </Card>
    </Section>
  );
}

function InspectionList({ vehicleId, submittedAt }: { vehicleId: string; submittedAt: string | null }) {
  const inspections = useVehicleInspections(vehicleId);
  if (inspections.isPending || !inspections.data?.length) return null;
  if (inspections.isError) return <ErrorState error={inspections.error} onRetry={inspections.refetch} />;
  return (
    <Card>
      <Collapsible title="Inspection records" icon="clipboard-text-clock-outline" summary={`${inspections.data.length} recorded`} initiallyOpen>
        {inspections.data.map((i) => {
          // Use the inspection's own keys: older inspections used an earlier checklist.
          const failed = Object.entries(i.checklist as Record<string, boolean>)
            .filter(([, passed]) => passed !== true)
            .map(([k]) => k as keyof typeof CHECKLIST_INFO);
          const stale = submittedAt != null && i.created_at < submittedAt;
          return (
            <View key={i.id} style={styles.inspection}>
              <View style={styles.badges}>
                <Badge label={i.passed ? 'Passed' : 'Not passed'} tone={i.passed ? 'success' : 'danger'} />
                <Badge label={INSPECTION_METHOD[i.method].label} tone="info" />
                {stale ? <Badge label="Earlier submission" tone="neutral" /> : null}
              </View>
              <AppText variant="caption">
                {formatDateTime(i.inspected_at)}
                {i.inspector ? ` · ${i.inspector.full_name}` : ''}
                {i.location ? ` · ${i.location}` : ''}
              </AppText>
              {failed.length ? (
                <AppText variant="caption" color="danger">
                  Failed: {failed.map((k) => CHECKLIST_INFO[k]?.label ?? k).join('; ')}
                </AppText>
              ) : null}
              {i.notes ? (
                <AppText variant="caption" color="text">
                  {i.notes}
                </AppText>
              ) : null}
              <InspectionEvidence vehicleId={vehicleId} inspection={i} />
            </View>
          );
        })}
      </Collapsible>
    </Card>
  );
}

function ReasonSheet({
  vehicleId,
  target,
  onClose,
}: {
  vehicleId: string;
  target: { action: ReasonAction; kind?: VehicleDocumentKind } | null;
  onClose: () => void;
}) {
  const info = useRequestInfo();
  const reject = useRejectVehicle();
  const suspend = useSuspendVehicle();
  const revoke = useRevokeVehicle();
  const reinstate = useReinstateVehicle();
  const renewal = useReviewRenewal();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const copy = target ? REASON_COPY[target.action] : null;
  const busy = info.isPending || reject.isPending || suspend.isPending || revoke.isPending || reinstate.isPending || renewal.isPending;

  function close() {
    setText('');
    setError(null);
    onClose();
  }

  async function submit() {
    if (!target || !copy) return;
    const reason = text.trim();
    if (!copy.optional && reason.length < 10) return setError('Write a specific reason (at least 10 characters).');
    setError(null);
    try {
      if (target.action === 'info') await info.mutateAsync({ id: vehicleId, reason });
      if (target.action === 'reject') await reject.mutateAsync({ id: vehicleId, reason });
      if (target.action === 'suspend') await suspend.mutateAsync({ id: vehicleId, reason });
      if (target.action === 'revoke') await revoke.mutateAsync({ id: vehicleId, reason });
      if (target.action === 'reinstate') await reinstate.mutateAsync({ id: vehicleId, note: reason });
      if (target.action === 'renewal_reject' && target.kind) await renewal.mutateAsync({ id: vehicleId, kind: target.kind, accept: false, reason });
      close();
      notify('Saved', 'The collector has been notified.');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <BottomSheet visible={!!target} onClose={close} title={copy?.title}>
      {copy ? (
        <>
          <ChipGroup value={null} onChange={(p: string) => setText(p)} options={copy.presets.map((p) => ({ value: p, label: p }))} />
          <TextField label={copy.label} value={text} onChangeText={setText} multiline maxLength={500} error={error} />
          <Button title={copy.button} variant={copy.danger ? 'danger' : 'primary'} onPress={submit} loading={busy} />
        </>
      ) : null}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  wide: { maxWidth: 1200 },
  columns: { flexDirection: 'row', gap: Spacing.four, alignItems: 'flex-start' },
  column: { flex: 1, gap: Spacing.three },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  flex: { flex: 1, gap: 2 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  actions: { gap: Spacing.two },
  actionsRow: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
  renewal: { gap: Spacing.two },
  photoGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three },
  photoCell: { flexBasis: 150, flexGrow: 1, maxWidth: 240, gap: 2 },
  photo: { width: '100%', aspectRatio: 4 / 3, borderRadius: Radius.md },
  photoMissing: { alignItems: 'center', justifyContent: 'center', borderWidth: 1.5, borderStyle: 'dashed' },
  checkItem: { gap: Spacing.two, paddingVertical: Spacing.one },
  inspection: { gap: Spacing.one, paddingVertical: Spacing.two },
});
