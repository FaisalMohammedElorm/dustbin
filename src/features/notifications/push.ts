/* eslint-disable import/namespace -- AndroidImportance, AndroidNotificationVisibility and
   IosAuthorizationStatus are re-exported by expo-notifications via `export *` from its
   types modules, which eslint-plugin-import cannot follow (TypeScript resolves them). */
import { useQueryClient } from '@tanstack/react-query';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { useEffect, useRef } from 'react';
import { Linking, Platform } from 'react-native';

import { qk } from '@/features/query-keys';
import { openNotificationTarget, type NotificationTarget } from '@/features/notifications/routes';
import { localStore } from '@/lib/local-store';
import { reportError } from '@/lib/monitoring';
import { rpc } from '@/services/client';
import { markNotificationsRead } from '@/services/engagement';
import type { AppRole, Profile } from '@/types/models';

/**
 * Push notifications through Expo's push service (FCM on Android, APNs on iOS).
 * The server writes every notification to public.notifications; the
 * background-worker Edge Function sends it to the devices registered here.
 *
 * Device storage holds only the Expo push token (an address for this device, not
 * a credential) and whether the user turned push off on this device.
 */
const TOKEN_KEY = 'push:token';
const OPT_OUT_KEY = 'push:opted-out';
export const ANDROID_CHANNEL = 'default';

export type PushStatus = 'enabled' | 'denied' | 'undetermined' | 'off' | 'unavailable';

// Foreground behaviour: show the banner and add it to the list; bodies never
// contain personal details, so they are safe on a lock screen.
if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
}

function projectId(): string | null {
  const fromConfig = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
  return fromConfig ?? Constants.easConfig?.projectId ?? null;
}

/** Why push cannot work in this build, or null when it can. */
export function pushUnavailableReason(): string | null {
  if (Platform.OS === 'web') return 'Push notifications are available in the mobile app.';
  if (!Device.isDevice && Platform.OS === 'ios') return 'Push notifications need a physical iPhone.';
  if (!projectId()) return 'Push notifications are not configured for this build yet.';
  return null;
}

async function ensureAndroidChannel() {
  if (Platform.OS !== 'android') return;
  // Must exist before requesting a token so Android 13+ shows the permission prompt.
  await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL, {
    name: 'Pickups and account updates',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 200, 150, 200],
    lightColor: '#16863B',
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
  });
}

function isGranted(p: Notifications.NotificationPermissionsStatus) {
  if (Platform.OS === 'ios') {
    const s = p.ios?.status;
    return (
      s === Notifications.IosAuthorizationStatus.AUTHORIZED ||
      s === Notifications.IosAuthorizationStatus.PROVISIONAL ||
      s === Notifications.IosAuthorizationStatus.EPHEMERAL
    );
  }
  return p.granted;
}

export async function getPushStatus(): Promise<PushStatus> {
  if (pushUnavailableReason()) return 'unavailable';
  const perm = await Notifications.getPermissionsAsync();
  if (!isGranted(perm)) return perm.canAskAgain ? 'undetermined' : 'denied';
  if (localStore.get<boolean>(OPT_OUT_KEY)) return 'off';
  return localStore.get<string>(TOKEN_KEY) ? 'enabled' : 'undetermined';
}

async function registerToken(token: string) {
  await rpc('register_push_token', {
    p_token: token,
    p_platform: Platform.OS,
    p_device_name: Device.modelName ?? null,
    p_app_version: Constants.expoConfig?.version ?? null,
  });
  localStore.set(TOKEN_KEY, token);
}

/**
 * Turns push on for this device. Asks for permission only when `ask` is true,
 * so callers decide the moment (settings toggle, after booking a pickup…).
 */
export async function enablePush(ask: boolean): Promise<PushStatus> {
  if (pushUnavailableReason()) return 'unavailable';
  await ensureAndroidChannel();
  let perm = await Notifications.getPermissionsAsync();
  if (!isGranted(perm) && ask && perm.canAskAgain) {
    perm = await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowBadge: true, allowSound: true } });
  }
  if (!isGranted(perm)) return perm.canAskAgain ? 'undetermined' : 'denied';
  const { data } = await Notifications.getExpoPushTokenAsync({ projectId: projectId()! });
  await registerToken(data);
  localStore.remove(OPT_OUT_KEY);
  return 'enabled';
}

/** Turns push off for this device only (in-app notifications continue). */
export async function disablePush() {
  const token = localStore.get<string>(TOKEN_KEY);
  localStore.set(OPT_OUT_KEY, true);
  localStore.remove(TOKEN_KEY);
  if (token) await rpc('unregister_push_token', { p_token: token });
  await Notifications.setBadgeCountAsync(0).catch(() => undefined);
}

/** Detaches this device from the account before signing out or deleting it. */
export async function unregisterPushForSignOut() {
  const token = localStore.get<string>(TOKEN_KEY);
  localStore.remove(TOKEN_KEY);
  if (Platform.OS !== 'web') await Notifications.setBadgeCountAsync(0).catch(() => undefined);
  if (!token) return;
  try {
    await rpc('unregister_push_token', { p_token: token });
  } catch {
    // Offline sign-out still succeeds; the server drops the token when Expo
    // reports it unregistered, and the next sign-in on this device reassigns it.
  }
}

export const openSystemNotificationSettings = () => Linking.openSettings();

type PushData = { notificationId?: string; jobId?: string; vehicleId?: string; category?: string };

function targetFrom(data: PushData): NotificationTarget {
  return { job_id: data.jobId ?? null, vehicle_id: data.vehicleId ?? null, category: data.category ?? null };
}

/**
 * Root-level wiring while signed in: refreshes this device's registration when
 * permission is already granted, follows token rotation, refreshes the inbox when
 * a push arrives in the foreground, and opens the right screen when a push is
 * tapped — including the tap that launched the app from a terminated state.
 */
export function usePushNotifications(profile: Profile | null) {
  const queryClient = useQueryClient();
  const role: AppRole | null = profile?.role ?? null;
  const roleRef = useRef(role);
  const lastResponse = Notifications.useLastNotificationResponse();
  const handled = useRef<string | null>(null);

  useEffect(() => {
    roleRef.current = role;
  }, [role]);

  // Silent refresh: never prompts. Keeps last_seen_at current and re-links the
  // device to whoever is signed in now.
  useEffect(() => {
    if (!profile || Platform.OS === 'web' || localStore.get<boolean>(OPT_OUT_KEY)) return;
    enablePush(false).catch((e) => reportError('error', e, 'push-register'));
  }, [profile]);

  useEffect(() => {
    if (!profile || Platform.OS === 'web') return;
    const tokenSub = Notifications.addPushTokenListener(() => {
      if (!localStore.get<boolean>(OPT_OUT_KEY)) enablePush(false).catch((e) => reportError('error', e, 'push-rotate'));
    });
    const receivedSub = Notifications.addNotificationReceivedListener(() => {
      queryClient.invalidateQueries({ queryKey: qk.notifications });
    });
    return () => {
      tokenSub.remove();
      receivedSub.remove();
    };
  }, [profile, queryClient]);

  useEffect(() => {
    if (!profile || !lastResponse) return;
    if (lastResponse.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const id = lastResponse.notification.request.identifier;
    if (handled.current === id) return;
    handled.current = id;
    const data = (lastResponse.notification.request.content.data ?? {}) as PushData;
    if (data.notificationId) {
      markNotificationsRead([data.notificationId])
        .then(() => queryClient.invalidateQueries({ queryKey: qk.notifications }))
        .catch(() => undefined);
    }
    openNotificationTarget(targetFrom(data), roleRef.current);
    Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
  }, [lastResponse, profile, queryClient]);
}
