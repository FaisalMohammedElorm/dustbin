import { RoleTabs } from '@/components/role-tabs';
import { useVehicleQueue } from '@/features/vehicles/hooks';

export default function OpsLayout() {
  const queue = useVehicleQueue();
  const toReview = (queue.data ?? []).filter(
    (v) => v.status === 'pending_verification' || v.status === 'under_review' || v.documents.some((d) => d.pending_storage_path),
  ).length;
  return (
    <RoleTabs
      tabs={[
        { name: 'index', title: 'Dispatch', icon: 'view-dashboard-outline', activeIcon: 'view-dashboard', headerShown: false },
        { name: 'jobs', title: 'All jobs', icon: 'clipboard-list-outline', activeIcon: 'clipboard-list' },
        { name: 'collectors', title: 'Collectors', icon: 'account-hard-hat-outline', activeIcon: 'account-hard-hat' },
        { name: 'vehicles', title: 'Vehicles', icon: 'truck-check-outline', activeIcon: 'truck-check', badge: toReview || undefined },
        { name: 'recycling', title: 'Recycling', icon: 'recycle' },
        { name: 'account', title: 'Profile', icon: 'account-circle-outline', activeIcon: 'account-circle' },
      ]}
    />
  );
}
