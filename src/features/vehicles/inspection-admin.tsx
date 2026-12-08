import { Image } from 'expo-image';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible } from '@/components/ui/collapsible';
import { Icon } from '@/components/ui/icon';
import { Divider, Notice, Section } from '@/components/ui/layout';
import { ProgressBar } from '@/components/ui/progress-bar';
import { AppText } from '@/components/ui/text';
import { TextField } from '@/components/ui/text-field';
import { DOCUMENT_KIND_INFO } from '@/constants/labels';
import { Radius, Spacing } from '@/constants/theme';
import { daysUntil, formatIsoDate, parseDisplayDate } from '@/domain/vehicle';
import {
  useCancelInspection,
  useDocumentHistory,
  useScheduleInspection,
  useSetReinspection,
  useUploadInspectionEvidence,
  useVehicleAppointments,
  useVehicleUrls,
} from '@/features/vehicles/hooks';
import { ImagePreview } from '@/features/vehicles/image-preview';
import { pickDocument } from '@/features/vehicles/pickers';
import { openStoredFile } from '@/features/vehicles/upload-slots';
import { useTheme } from '@/hooks/use-theme';
import { confirm, notify } from '@/lib/dialogs';
import { errorMessage, formatDateTime } from '@/lib/format';
import type { Vehicle, VehicleAppointment, VehicleDocumentHistory, VehicleInspection } from '@/types/models';

const APPOINTMENT_STATUS: Record<VehicleAppointment['status'], { label: string; tone: 'info' | 'success' | 'neutral' | 'danger' }> = {
  scheduled: { label: 'Booked', tone: 'info' },
  completed: { label: 'Completed', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  missed: { label: 'Not recorded', tone: 'danger' },
};

/** "DD/MM/YYYY" + "HH:MM" (Ghana time, UTC+0) → ISO timestamp, or null when invalid. */
export function parseDisplayDateTime(date: string, time: string): string | null {
  const day = parseDisplayDate(date);
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!day || !m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${day}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`;
}

/** Book, view and cancel physical inspections (dispatch). */
export function InspectionBookings({ vehicle }: { vehicle: Vehicle }) {
  const appointments = useVehicleAppointments(vehicle.id);
  const schedule = useScheduleInspection();
  const cancel = useCancelInspection();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [time, setTime] = useState('10:00');
  const [location, setLocation] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const canBook = vehicle.status !== 'not_submitted' && vehicle.status !== 'rejected';
  const list = appointments.data ?? [];

  async function book() {
    setError(null);
    const at = parseDisplayDateTime(date, time);
    if (!at) return setError('Enter the date as DD/MM/YYYY and the time as HH:MM.');
    if (location.trim().length < 2) return setError('Enter where the inspection will take place.');
    try {
      await schedule.mutateAsync({ vehicleId: vehicle.id, scheduledFor: at, location: location.trim(), notes: notes.trim() });
      setOpen(false);
      setDate('');
      setNotes('');
      appointments.refetch();
      notify('Inspection booked', 'The collector has been notified.');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function onCancel(a: VehicleAppointment) {
    if (!(await confirm('Cancel this inspection?', 'The collector will be notified.', 'Cancel inspection', true))) return;
    try {
      await cancel.mutateAsync({ id: a.id, reason: 'Cancelled by DustBin dispatch' });
      appointments.refetch();
    } catch (e) {
      notify('Could not cancel', errorMessage(e));
    }
  }

  if (!canBook && !list.length) return null;
  return (
    <Section title="Physical inspections">
      <Card>
        {list.length === 0 ? <AppText variant="caption">No inspections booked.</AppText> : null}
        {list.map((a, i) => (
          <View key={a.id} style={styles.item}>
            {i > 0 ? <Divider /> : null}
            <View style={styles.rowBetween}>
              <View style={styles.flex}>
                <AppText variant="label">{formatDateTime(a.scheduled_for)}</AppText>
                <AppText variant="caption">
                  {a.location}
                  {a.purpose === 'reinspection' ? ' · Re-inspection' : ''}
                </AppText>
                {a.notes ? <AppText variant="caption">{a.notes}</AppText> : null}
              </View>
              <Badge label={APPOINTMENT_STATUS[a.status].label} tone={APPOINTMENT_STATUS[a.status].tone} />
            </View>
            {a.status === 'scheduled' ? (
              <Button title="Cancel booking" variant="ghost" size="sm" onPress={() => onCancel(a)} loading={cancel.isPending} />
            ) : null}
          </View>
        ))}
        {canBook && !open ? <Button title="Book an inspection" variant="outline" icon="calendar-plus" onPress={() => setOpen(true)} /> : null}
        {open ? (
          <View style={styles.form}>
            <View style={styles.row}>
              <View style={styles.flex}>
                <TextField label="Date" value={date} onChangeText={setDate} placeholder="DD/MM/YYYY" keyboardType="numbers-and-punctuation" maxLength={10} />
              </View>
              <View style={styles.time}>
                <TextField label="Time" value={time} onChangeText={setTime} placeholder="HH:MM" keyboardType="numbers-and-punctuation" maxLength={5} />
              </View>
            </View>
            <TextField label="Location" value={location} onChangeText={setLocation} placeholder="e.g. DustBin yard, Kasoa" maxLength={200} />
            <TextField label="Notes for the collector (optional)" value={notes} onChangeText={setNotes} maxLength={500} multiline />
            {error ? <Notice tone="danger">{error}</Notice> : null}
            <View style={styles.row}>
              <Button title="Book inspection" icon="calendar-check" onPress={book} loading={schedule.isPending} style={styles.flex} />
              <Button title="Close" variant="ghost" onPress={() => setOpen(false)} />
            </View>
          </View>
        ) : null}
      </Card>
    </Section>
  );
}

/** Periodic re-inspection deadline for an approved vehicle (dispatch). */
export function ReinspectionCard({ vehicle }: { vehicle: Vehicle }) {
  const set = useSetReinspection();
  const [date, setDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!['approved', 'suspended', 'expired'].includes(vehicle.status)) return null;
  const due = vehicle.next_inspection_due;
  const days = due ? daysUntil(due) : null;

  async function save(dueOn: string | null) {
    setError(null);
    try {
      await set.mutateAsync({ vehicleId: vehicle.id, dueOn, reason: dueOn ? 'Periodic re-inspection' : 'Re-inspection cleared' });
      setDate('');
      notify(dueOn ? 'Re-inspection required' : 'Re-inspection cleared');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Section title="Periodic re-inspection">
      <Card>
        {due ? (
          <Notice tone={days != null && days < 0 ? 'danger' : days != null && days <= 7 ? 'warning' : 'info'} icon="calendar-clock">
            {days != null && days < 0
              ? `Overdue since ${formatIsoDate(due)}. The collector cannot go online until it is recorded.`
              : `Due by ${formatIsoDate(due)}. The collector is reminded 7 days before and taken offline if it is missed.`}
          </Notice>
        ) : (
          <AppText variant="caption">No re-inspection scheduled. Set a date to require one.</AppText>
        )}
        <TextField label="Re-inspect by" value={date} onChangeText={setDate} placeholder="DD/MM/YYYY" keyboardType="numbers-and-punctuation" maxLength={10} />
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <View style={styles.row}>
          <Button
            title="Set date"
            icon="calendar-edit"
            style={styles.flex}
            loading={set.isPending}
            onPress={() => {
              const iso = parseDisplayDate(date);
              if (!iso) return setError('Enter the date as DD/MM/YYYY.');
              save(iso);
            }}
          />
          {due ? <Button title="Clear" variant="ghost" onPress={() => save(null)} disabled={set.isPending} /> : null}
        </View>
      </Card>
    </Section>
  );
}

/** Photos and PDFs attached to an inspection, with an upload control for dispatch. */
export function InspectionEvidence({ vehicleId, inspection }: { vehicleId: string; inspection: VehicleInspection }) {
  const theme = useTheme();
  const evidence = inspection.evidence ?? [];
  const urls = useVehicleUrls(evidence.map((e) => e.storage_path));
  const upload = useUploadInspectionEvidence();
  const [progress, setProgress] = useState<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  async function attach(source: 'camera' | 'files') {
    const picked = await pickDocument(source);
    if (picked.error) return notify('Cannot attach file', picked.error);
    if (!picked.value) return;
    setProgress(0);
    try {
      await upload.mutateAsync({ vehicleId, inspectionId: inspection.id, file: picked.value, caption: '', onProgress: setProgress });
    } catch (e) {
      notify('Upload failed', errorMessage(e));
    } finally {
      setProgress(null);
    }
  }

  return (
    <View style={styles.evidence}>
      {evidence.length ? (
        <View style={styles.thumbs}>
          {evidence.map((e) => {
            const url = urls.data?.[e.storage_path];
            return (
              <Pressable
                key={e.id}
                accessibilityRole="button"
                accessibilityLabel={e.mime_type === 'application/pdf' ? 'Open inspection document' : 'View inspection photo'}
                onPress={() => url && openStoredFile(url, e.mime_type, setPreview)}
                style={[styles.thumb, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }]}>
                {e.mime_type === 'application/pdf' || !url ? (
                  <Icon name={e.mime_type === 'application/pdf' ? 'file-pdf-box' : 'image-outline'} size={26} color="textSecondary" />
                ) : (
                  <Image source={{ uri: url }} style={styles.thumbImage} contentFit="cover" />
                )}
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {progress != null ? <ProgressBar value={progress} label="Uploading inspection evidence" /> : null}
      <View style={styles.row}>
        <Button title="Take photo" variant="ghost" size="sm" icon="camera-outline" onPress={() => attach('camera')} disabled={progress != null} />
        <Button title="Attach file" variant="ghost" size="sm" icon="paperclip" onPress={() => attach('files')} disabled={progress != null} />
      </View>
      <ImagePreview uri={preview} title="Inspection evidence" onClose={() => setPreview(null)} />
    </View>
  );
}

const OUTCOME: Record<VehicleDocumentHistory['outcome'], string> = {
  superseded: 'Replaced',
  renewal_rejected: 'Renewal not accepted',
  renewal_replaced: 'Renewal withdrawn',
};

/** Earlier and rejected versions of the vehicle's documents (collector and dispatch). */
export function DocumentHistoryList({ vehicleId }: { vehicleId: string }) {
  const history = useDocumentHistory(vehicleId);
  const rows = history.data ?? [];
  const urls = useVehicleUrls(rows.map((r) => r.storage_path));
  const [preview, setPreview] = useState<string | null>(null);
  if (!rows.length) return null;
  return (
    <Card>
      <Collapsible title="Document history" icon="file-clock-outline" summary={`${rows.length} earlier version${rows.length > 1 ? 's' : ''}`}>
        {rows.map((r, i) => {
          const url = urls.data?.[r.storage_path];
          return (
            <View key={r.id} style={styles.item}>
              {i > 0 ? <Divider /> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open earlier ${DOCUMENT_KIND_INFO[r.kind].label}`}
                disabled={!url}
                onPress={() => url && openStoredFile(url, r.mime_type, setPreview)}
                style={styles.rowBetween}>
                <View style={styles.flex}>
                  <AppText variant="label">{DOCUMENT_KIND_INFO[r.kind].label}</AppText>
                  <AppText variant="caption">
                    Uploaded {formatDateTime(r.uploaded_at)}
                    {r.expires_on ? ` · expired/expires ${formatIsoDate(r.expires_on)}` : ''}
                  </AppText>
                </View>
                <Badge label={OUTCOME[r.outcome]} tone={r.outcome === 'renewal_rejected' ? 'danger' : 'neutral'} />
              </Pressable>
            </View>
          );
        })}
      </Collapsible>
      <ImagePreview uri={preview} title="Earlier document" onClose={() => setPreview(null)} />
    </Card>
  );
}

/** Next booked inspection, for the collector's verification hub. */
export function UpcomingInspection({ vehicle }: { vehicle: Vehicle }) {
  const appointments = useVehicleAppointments(vehicle.id);
  const next = (appointments.data ?? [])
    .filter((a) => a.status === 'scheduled')
    .sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for))[0];
  const due = vehicle.next_inspection_due;
  const days = due ? daysUntil(due) : null;
  if (!next && !due) return null;
  return (
    <>
      {next ? (
        <Notice tone="info" icon="calendar-check">
          <AppText variant="label">Inspection booked</AppText>
          <AppText variant="caption" color="text">
            {formatDateTime(next.scheduled_for)} at {next.location}
            {next.notes ? `. ${next.notes}` : ''}
          </AppText>
        </Notice>
      ) : null}
      {due && vehicle.status === 'approved' ? (
        <Notice tone={days != null && days < 0 ? 'danger' : days != null && days <= 7 ? 'warning' : 'info'} icon="calendar-clock">
          {days != null && days < 0
            ? `Your re-inspection was due on ${formatIsoDate(due)}. Contact DustBin to book it before you can go online.`
            : `Your vehicle must be re-inspected by ${formatIsoDate(due)}. DustBin will book a time with you.`}
        </Notice>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  item: { gap: Spacing.two },
  row: { flexDirection: 'row', gap: Spacing.two, alignItems: 'flex-end', flexWrap: 'wrap' },
  rowBetween: { flexDirection: 'row', gap: Spacing.two, alignItems: 'center', justifyContent: 'space-between' },
  time: { width: 110 },
  form: { gap: Spacing.three },
  evidence: { gap: Spacing.two },
  thumbs: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  thumb: { width: 64, height: 64, borderRadius: Radius.sm, borderWidth: 1, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  thumbImage: { width: '100%', height: '100%' },
});
