import { router } from 'expo-router';

import type { AppRole } from '@/types/models';

export type NotificationTarget = {
  job_id?: string | null;
  vehicle_id?: string | null;
  category?: string | null;
};

/**
 * Opens the screen a notification is about. Shared by the in-app inbox and
 * push-notification taps, so both always land in the same place.
 */
export function openNotificationTarget(n: NotificationTarget, role: AppRole | null | undefined) {
  if (n.job_id) {
    router.push({ pathname: '/job/[id]', params: { id: n.job_id } });
  } else if (n.vehicle_id && role === 'ops') {
    router.push({ pathname: '/vehicle-review/[id]', params: { id: n.vehicle_id } });
  } else if (role === 'collector' && (n.vehicle_id || n.category === 'vehicle')) {
    router.push('/vehicle-verification');
  } else if (n.category === 'account' && role === 'ops') {
    router.push('/ops/collectors');
  } else if (n.category === 'support') {
    router.push('/help');
  } else {
    router.push(inboxPath(role));
  }
}

function inboxPath(role: AppRole | null | undefined) {
  switch (role) {
    case 'collector':
      return '/collector/notifications' as const;
    case 'ops':
    case 'partner':
      return '/inbox' as const;
    default:
      return '/customer/notifications' as const;
  }
}
