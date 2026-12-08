import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import { MAX_PHOTO_AGE_DAYS, MAX_UPLOAD_BYTES, MIN_PHOTO_SIDE, parseExifDate } from '@/domain/vehicle';
import type { LocalPhoto } from '@/services/photos';
import type { PickedDocument } from '@/services/vehicles';

type Result<T> = { value: T | null; error: string | null };

async function cameraAllowed(): Promise<string | null> {
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (perm.granted) return null;
  return perm.canAskAgain
    ? 'Camera permission is needed to take a photo. You can choose one from your gallery instead.'
    : 'Camera access is turned off for DustBin Africa. Enable it in Settings, or use your gallery.';
}

async function libraryAllowed(): Promise<string | null> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted && Platform.OS === 'ios' && !perm.canAskAgain) {
    return 'Photo access is turned off for DustBin Africa. Enable it in Settings.';
  }
  return null;
}

/** Validates an image asset: type, size, resolution and (when known) age. */
export function validateImageAsset(
  asset: Pick<ImagePicker.ImagePickerAsset, 'width' | 'height' | 'fileSize' | 'mimeType' | 'exif'>,
  opts: { checkAge: boolean },
  now = new Date(),
): string | null {
  if (asset.mimeType && !/^image\/(jpeg|jpg|png|heic|heif|webp)$/i.test(asset.mimeType)) {
    return 'Choose a JPEG, PNG or HEIC photo.';
  }
  if (asset.fileSize != null && asset.fileSize > MAX_UPLOAD_BYTES * 3) {
    return 'This photo is too large. Choose a smaller photo.';
  }
  if (Math.min(asset.width, asset.height) < MIN_PHOTO_SIDE) {
    return `This photo is too small to review. Use a clear photo at least ${MIN_PHOTO_SIDE} pixels on each side.`;
  }
  if (opts.checkAge) {
    const taken = parseExifDate(asset.exif?.DateTimeOriginal ?? asset.exif?.DateTime);
    if (taken && now.getTime() - taken.getTime() > MAX_PHOTO_AGE_DAYS * 86_400_000) {
      return 'This photo is more than 6 months old. Take a new photo so DustBin can see the vehicle’s current condition.';
    }
  }
  return null;
}

/** Vehicle photo from the camera or gallery. Gallery photos must be recent. */
export async function pickVehiclePhoto(source: 'camera' | 'library'): Promise<Result<LocalPhoto>> {
  const denied = source === 'camera' ? await cameraAllowed() : await libraryAllowed();
  if (denied) return { value: null, error: denied };
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.85, exif: source === 'library' };
  const r = source === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
  if (r.canceled) return { value: null, error: null };
  const asset = r.assets[0];
  const error = validateImageAsset(asset, { checkAge: source === 'library' });
  if (error) return { value: null, error };
  return { value: { uri: asset.uri, width: asset.width, height: asset.height }, error: null };
}

/** Document as a camera photo, or a PDF / image from files. */
export async function pickDocument(source: 'camera' | 'files'): Promise<Result<PickedDocument>> {
  if (source === 'camera') {
    const denied = await cameraAllowed();
    if (denied) return { value: null, error: denied };
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.85 });
    if (r.canceled) return { value: null, error: null };
    const a = r.assets[0];
    const error = validateImageAsset(a, { checkAge: false });
    if (error) return { value: null, error };
    return { value: { uri: a.uri, mimeType: 'image/jpeg', name: 'document.jpg', width: a.width, height: a.height }, error: null };
  }

  const r = await DocumentPicker.getDocumentAsync({
    type: ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif'],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (r.canceled) return { value: null, error: null };
  const a = r.assets[0];
  const mime = a.mimeType ?? (/\.pdf$/i.test(a.name) ? 'application/pdf' : '');
  if (!/^(application\/pdf|image\/(jpeg|png|heic|heif))$/i.test(mime)) {
    return { value: null, error: 'Upload a PDF or a photo (JPEG, PNG or HEIC) of the document.' };
  }
  if (a.size != null && a.size > MAX_UPLOAD_BYTES) {
    return { value: null, error: 'This file is larger than 10 MB. Upload a smaller file or take a photo instead.' };
  }
  if (a.size === 0) return { value: null, error: 'This file is empty. Choose another file.' };
  return { value: { uri: a.uri, mimeType: mime.toLowerCase(), name: a.name }, error: null };
}
