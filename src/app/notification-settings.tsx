import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Divider, Notice } from '@/components/ui/layout';
import { ToggleRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { AppText } from '@/components/ui/text';
import { useAuth, useProfile } from '@/features/auth/auth-provider';
import {
  disablePush,
  enablePush,
  getPushStatus,
  openSystemNotificationSettings,
  pushUnavailableReason,
  type PushStatus,
} from '@/features/notifications/push';
import { notify } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';
import type { Profile } from '@/types/models';

type PrefKey = 'notify_job_updates' | 'notify_payment_updates' | 'notify_announcements';

export default function NotificationSettings() {
  const profile = useProfile();
  const { updateProfile } = useAuth();
  const [saving, setSaving] = useState<PrefKey | 'push' | null>(null);
  const [push, setPush] = useState<PushStatus | null>(null);

  // Re-read on focus: the user may have changed permission in system settings.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      getPushStatus().then((s) => active && setPush(s), () => active && setPush('unavailable'));
      return () => {
        active = false;
      };
    }, []),
  );

  async function togglePush(on: boolean) {
    setSaving('push');
    try {
      if (on) setPush(await enablePush(true));
      else {
        await disablePush();
        setPush('off');
      }
    } catch (e) {
      notify('Could not update push notifications', errorMessage(e));
    } finally {
      setSaving(null);
    }
  }

  async function toggle(key: PrefKey, value: boolean) {
    setSaving(key);
    try {
      await updateProfile({ [key]: value } as Partial<Pick<Profile, PrefKey>>);
    } catch (e) {
      notify('Could not save', errorMessage(e));
    } finally {
      setSaving(null);
    }
  }

  return (
    <Screen edges={['bottom']}>
      <Card>
        <ToggleRow
          label="Push notifications on this device"
          detail={
            push === 'unavailable'
              ? (pushUnavailableReason() ?? 'Not available on this device.')
              : push === 'denied'
                ? 'Blocked in your phone settings.'
                : 'Alerts on your lock screen, even when the app is closed.'
          }
          value={push === 'enabled'}
          onChange={togglePush}
          disabled={saving !== null || push === null || push === 'unavailable' || push === 'denied'}
        />
        {push === 'denied' ? (
          <Button title="Open phone settings" variant="outline" size="sm" icon="cog-outline" onPress={openSystemNotificationSettings} />
        ) : null}
      </Card>
      <AppText variant="overline">What to notify me about</AppText>
      <Card>
        <ToggleRow
          label="Pickup updates"
          detail="Assignment, arrival, completion and cancellations"
          value={profile.notify_job_updates}
          onChange={(v) => toggle('notify_job_updates', v)}
          disabled={saving !== null}
        />
        <Divider />
        <ToggleRow
          label="Payment updates"
          detail="When a payment is recorded for your pickup"
          value={profile.notify_payment_updates}
          onChange={(v) => toggle('notify_payment_updates', v)}
          disabled={saving !== null}
        />
        <Divider />
        <ToggleRow
          label="Service announcements"
          detail="New areas and services (occasional)"
          value={profile.notify_announcements}
          onChange={(v) => toggle('notify_announcements', v)}
          disabled={saving !== null}
        />
      </Card>
      <Notice icon="information-outline">
        <AppText variant="caption" color="text">
          These choices apply to your DustBin inbox and to push notifications. Account, security and verification messages are
          always sent. Notifications never show names, phone numbers or addresses on your lock screen.
        </AppText>
      </Notice>
    </Screen>
  );
}
