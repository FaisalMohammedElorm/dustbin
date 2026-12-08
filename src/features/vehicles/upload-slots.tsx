import { Image } from 'expo-image';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon, type IconName } from '@/components/ui/icon';
import { Notice } from '@/components/ui/layout';
import { ProgressBar } from '@/components/ui/progress-bar';
import { AppText } from '@/components/ui/text';
import { TextField } from '@/components/ui/text-field';
import { DOCUMENT_KIND_INFO, PHOTO_KIND_INFO, type Tone } from '@/constants/labels';
import { Radius, Spacing } from '@/constants/theme';
import { daysUntil, documentNeedsExpiry, expiryState, formatIsoDate, parseDisplayDate } from '@/domain/vehicle';
import { ImagePreview } from '@/features/vehicles/image-preview';
import { pickDocument, pickVehiclePhoto } from '@/features/vehicles/pickers';
import { useUploadVehicleDocument, useUploadVehiclePhoto } from '@/features/vehicles/hooks';
import { useTheme } from '@/hooks/use-theme';
import { errorMessage } from '@/lib/format';
import type { PickedDocument } from '@/services/vehicles';
import type { VehicleDocument, VehicleDocumentKind, VehiclePhoto, VehiclePhotoKind } from '@/types/models';

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------
export function ExpiryBadge({ expiresOn }: { expiresOn: string | null }) {
  const state = expiryState(expiresOn);
  if (state === 'none') return null;
  const days = daysUntil(expiresOn!);
  const map: Record<Exclude<typeof state, 'none'>, { label: string; tone: Tone }> = {
    valid: { label: `Valid until ${formatIsoDate(expiresOn)}`, tone: 'success' },
    expiring: { label: days === 0 ? 'Expires today' : `Expires in ${days} day${days === 1 ? '' : 's'}`, tone: 'warning' },
    expired: { label: `Expired ${formatIsoDate(expiresOn)}`, tone: 'danger' },
  };
  return <Badge label={map[state].label} tone={map[state].tone} />;
}

/** Opens a stored file: images in the in-app viewer, PDFs in the browser. */
export async function openStoredFile(url: string, mime: string, showImage: (url: string) => void) {
  if (mime === 'application/pdf') {
    if (Platform.OS === 'web') await Linking.openURL(url);
    else await WebBrowser.openBrowserAsync(url);
  } else {
    showImage(url);
  }
}

function SlotFrame({ children, highlight }: { children: React.ReactNode; highlight?: 'danger' | 'warning' | null }) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.slot,
        {
          backgroundColor: theme.surface,
          borderColor: highlight === 'danger' ? theme.danger : highlight === 'warning' ? theme.warning : theme.border,
        },
      ]}>
      {children}
    </View>
  );
}

function Thumb({ uri, icon, label, onPress }: { uri: string | null; icon: IconName; label: string; onPress?: () => void }) {
  const theme = useTheme();
  const content = uri ? (
    <Image source={{ uri }} style={styles.thumb} contentFit="cover" accessibilityLabel={label} transition={150} />
  ) : (
    <View style={[styles.thumb, styles.thumbEmpty, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }]}>
      <Icon name={icon} size={30} color="textMuted" />
    </View>
  );
  if (!onPress || !uri) return content;
  return (
    <Pressable onPress={onPress} accessibilityRole="imagebutton" accessibilityLabel={`View ${label}`} accessibilityHint="Opens a larger preview">
      {content}
    </Pressable>
  );
}

function SlotError({ message }: { message: string }) {
  return (
    <Notice tone="danger" icon="alert-circle-outline">
      <AppText variant="caption" color="text">
        {message}
      </AppText>
      {/Settings/.test(message) ? (
        <AppText variant="label" color="primary" onPress={() => Linking.openSettings()} accessibilityRole="link">
          Open Settings
        </AppText>
      ) : null}
    </Notice>
  );
}

// ---------------------------------------------------------------------------
// Photo slot
// ---------------------------------------------------------------------------
export function PhotoSlot({
  kind,
  photo,
  url,
  editable,
  collectorId,
  vehicleId,
  flagged,
}: {
  kind: VehiclePhotoKind;
  photo: VehiclePhoto | undefined;
  url: string | undefined;
  editable: boolean;
  collectorId: string;
  vehicleId: string;
  /** Highlight as missing after a failed submit attempt. */
  flagged?: boolean;
}) {
  const info = PHOTO_KIND_INFO[kind];
  const upload = useUploadVehiclePhoto();
  const [localUri, setLocalUri] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const busy = progress !== null;
  const shown = localUri ?? url ?? null;

  async function add(source: 'camera' | 'library') {
    setError(null);
    const { value, error: e } = await pickVehiclePhoto(source);
    if (e) setError(e);
    if (!value) return;
    setLocalUri(value.uri);
    setProgress(0);
    try {
      await upload.mutateAsync({ collectorId, vehicleId, kind, photo: value, replacing: photo?.storage_path, onProgress: setProgress });
    } catch (err) {
      setError(errorMessage(err));
      setLocalUri(null);
    } finally {
      setProgress(null);
    }
  }

  return (
    <SlotFrame highlight={flagged && !photo ? 'danger' : null}>
      <View style={styles.row}>
        <Thumb uri={shown} icon={info.icon} label={info.label} onPress={() => shown && setPreview(shown)} />
        <View style={styles.flex}>
          <AppText variant="bodyStrong">{info.label}</AppText>
          <AppText variant="caption">{info.hint}</AppText>
          {busy ? (
            <View style={styles.progress}>
              <ProgressBar value={progress} label={`Uploading ${info.label}`} />
              <AppText variant="caption">{progress < 1 ? `Uploading… ${Math.round(progress * 100)}%` : 'Saving…'}</AppText>
            </View>
          ) : photo ? (
            <View style={styles.statusRow}>
              <Icon name="check-circle" size={16} color="success" />
              <AppText variant="caption" color="success">
                Uploaded
              </AppText>
            </View>
          ) : (
            <AppText variant="caption" color={flagged ? 'danger' : 'warning'}>
              Required
            </AppText>
          )}
        </View>
      </View>
      {editable ? (
        <View style={styles.actions}>
          {Platform.OS !== 'web' ? (
            <Button
              title={photo ? 'Retake' : 'Take photo'}
              size="sm"
              variant={photo ? 'outline' : 'primary'}
              icon="camera-outline"
              onPress={() => add('camera')}
              disabled={busy}
              style={styles.flex}
            />
          ) : null}
          <Button
            title={photo ? 'Replace' : 'From gallery'}
            size="sm"
            variant="outline"
            icon="image-outline"
            onPress={() => add('library')}
            disabled={busy}
            style={styles.flex}
          />
        </View>
      ) : null}
      {error ? <SlotError message={error} /> : null}
      <ImagePreview uri={preview} title={info.label} onClose={() => setPreview(null)} />
    </SlotFrame>
  );
}

// ---------------------------------------------------------------------------
// Document slot
// ---------------------------------------------------------------------------
export type DocumentMode = 'edit' | 'renew' | 'readonly';

export function DocumentSlot({
  kind,
  doc,
  urls,
  mode,
  required,
  collectorId,
  vehicleId,
  flagged,
}: {
  kind: VehicleDocumentKind;
  doc: VehicleDocument | undefined;
  urls: Record<string, string>;
  mode: DocumentMode;
  required: boolean;
  collectorId: string;
  vehicleId: string;
  flagged?: boolean;
}) {
  const theme = useTheme();
  const info = DOCUMENT_KIND_INFO[kind];
  const needsExpiry = documentNeedsExpiry(kind);
  const upload = useUploadVehicleDocument();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<PickedDocument | null>(null);
  const [number, setNumber] = useState('');
  const [expiry, setExpiry] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const busy = progress !== null;
  const state = expiryState(doc?.expires_on);
  const url = doc ? urls[doc.storage_path] : undefined;
  const pendingUrl = doc?.pending_storage_path ? urls[doc.pending_storage_path] : undefined;
  const canChange = mode === 'edit' || (mode === 'renew' && !doc?.pending_storage_path);

  function startForm() {
    setOpen(true);
    setPicked(null);
    setNumber(mode === 'edit' ? (doc?.document_number ?? '') : '');
    setExpiry('');
    setFieldError(null);
    setError(null);
  }

  async function choose(source: 'camera' | 'files') {
    setError(null);
    const { value, error: e } = await pickDocument(source);
    if (e) setError(e);
    if (value) setPicked(value);
  }

  async function save() {
    if (!picked) return;
    setFieldError(null);
    let iso: string | null = null;
    if (needsExpiry || expiry.trim()) {
      iso = parseDisplayDate(expiry);
      if (!iso) return setFieldError('Enter the expiry date as DD/MM/YYYY.');
      if (daysUntil(iso) <= 0) return setFieldError('This document has expired. Upload a valid, current document.');
    }
    if (number.trim().length > 60) return setFieldError('Document number is too long.');
    setProgress(0);
    setError(null);
    try {
      await upload.mutateAsync({
        collectorId,
        vehicleId,
        kind,
        file: picked,
        documentNumber: number.trim(),
        expiresOn: iso,
        replacing: mode === 'edit' ? doc?.storage_path : null,
        onProgress: setProgress,
      });
      setOpen(false);
      setPicked(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setProgress(null);
    }
  }

  const highlight = (flagged && (!doc || state === 'expired')) || state === 'expired' ? 'danger' : state === 'expiring' ? 'warning' : null;

  return (
    <SlotFrame highlight={required ? highlight : null}>
      <View style={styles.row}>
        <Thumb
          uri={doc && doc.mime_type === 'image/jpeg' ? (url ?? null) : null}
          icon={doc?.mime_type === 'application/pdf' ? 'file-pdf-box' : info.icon}
          label={info.label}
          onPress={() => url && setPreview(url)}
        />
        <View style={styles.flex}>
          <AppText variant="bodyStrong">
            {info.label}
            {required ? '' : ' (optional)'}
          </AppText>
          <AppText variant="caption">{info.hint}</AppText>
          {doc ? (
            <>
              {doc.document_number ? <AppText variant="caption">No. {doc.document_number}</AppText> : null}
              <View style={styles.badges}>
                {doc.expires_on ? (
                  <ExpiryBadge expiresOn={doc.expires_on} />
                ) : (
                  <Badge label="Uploaded" tone="success" />
                )}
              </View>
            </>
          ) : (
            <AppText variant="caption" color={flagged ? 'danger' : 'warning'}>
              {required ? 'Required' : 'Not uploaded'}
            </AppText>
          )}
        </View>
      </View>

      {doc && url ? (
        <Button
          title={doc.mime_type === 'application/pdf' ? 'Open PDF' : 'View document'}
          size="sm"
          variant="ghost"
          icon="eye-outline"
          onPress={() => openStoredFile(url, doc.mime_type, setPreview)}
          style={styles.alignStart}
        />
      ) : null}

      {doc?.pending_storage_path ? (
        <Notice tone="info" icon="timer-sand">
          <AppText variant="caption" color="text">
            {`Renewal uploaded${doc.pending_expires_on ? ` (valid until ${formatIsoDate(doc.pending_expires_on)})` : ''}. DustBin is reviewing it; you keep working on your current document until it expires.`}
          </AppText>
          {pendingUrl ? (
            <AppText
              variant="label"
              color="primary"
              accessibilityRole="link"
              onPress={() => openStoredFile(pendingUrl, doc.pending_mime_type ?? 'image/jpeg', setPreview)}>
              View renewal
            </AppText>
          ) : null}
        </Notice>
      ) : null}

      {canChange && !open ? (
        <Button
          title={doc ? (mode === 'renew' ? 'Upload renewed document' : 'Replace document') : 'Add document'}
          size="sm"
          variant={doc ? 'outline' : 'primary'}
          icon={doc ? 'file-replace-outline' : 'file-upload-outline'}
          onPress={startForm}
        />
      ) : null}

      {open ? (
        <View style={[styles.form, { borderTopColor: theme.border }]}>
          {picked ? (
            <View style={styles.pickedRow}>
              <Icon name={picked.mimeType === 'application/pdf' ? 'file-pdf-box' : 'file-image-outline'} size={22} color="primary" />
              <AppText variant="caption" color="text" numberOfLines={1} style={styles.flex}>
                {picked.mimeType === 'application/pdf' ? picked.name : 'Photo of document'}
              </AppText>
              <AppText variant="label" color="primary" accessibilityRole="button" onPress={() => setPicked(null)}>
                Change
              </AppText>
            </View>
          ) : (
            <View style={styles.actions}>
              {Platform.OS !== 'web' ? (
                <Button title="Take photo" size="sm" variant="outline" icon="camera-outline" onPress={() => choose('camera')} style={styles.flex} />
              ) : null}
              <Button title="Choose file" size="sm" variant="outline" icon="paperclip" onPress={() => choose('files')} style={styles.flex} />
            </View>
          )}
          <TextField label="Document number (optional)" value={number} onChangeText={setNumber} autoCapitalize="characters" maxLength={60} />
          <TextField
            label={needsExpiry ? 'Expiry date' : 'Expiry date (if shown)'}
            value={expiry}
            onChangeText={setExpiry}
            placeholder="DD/MM/YYYY"
            keyboardType="numbers-and-punctuation"
            maxLength={10}
            error={fieldError}
            hint="As printed on the document"
          />
          {busy ? (
            <View style={styles.progress}>
              <ProgressBar value={progress} label={`Uploading ${info.label}`} />
              <AppText variant="caption">{progress < 1 ? `Uploading… ${Math.round(progress * 100)}%` : 'Saving…'}</AppText>
            </View>
          ) : null}
          <View style={styles.actions}>
            <Button title="Cancel" size="sm" variant="ghost" onPress={() => setOpen(false)} disabled={busy} style={styles.flex} />
            <Button title="Upload" size="sm" icon="cloud-upload-outline" onPress={save} disabled={!picked} loading={busy} style={styles.flex} />
          </View>
        </View>
      ) : null}

      {error ? <SlotError message={error} /> : null}
      <ImagePreview uri={preview} title={info.label} onClose={() => setPreview(null)} />
    </SlotFrame>
  );
}

const styles = StyleSheet.create({
  slot: { borderWidth: 1.5, borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.two + 4 },
  row: { flexDirection: 'row', gap: Spacing.three, alignItems: 'center' },
  flex: { flex: 1, gap: 2 },
  thumb: { width: 84, height: 84, borderRadius: Radius.md },
  thumbEmpty: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderStyle: 'dashed' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.one, marginTop: 2 },
  progress: { gap: Spacing.one, marginTop: Spacing.one },
  actions: { flexDirection: 'row', gap: Spacing.two },
  alignStart: { alignSelf: 'flex-start' },
  form: { gap: Spacing.three, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: Spacing.three },
  pickedRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
});
