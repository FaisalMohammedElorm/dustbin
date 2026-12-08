import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';

import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Icon } from '@/components/ui/icon';
import { ChipGroup } from '@/components/ui/option-card';
import { Avatar } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { SkeletonList } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { AppText } from '@/components/ui/text';
import { TextField } from '@/components/ui/text-field';
import { VEHICLES } from '@/constants/labels';
import { Motion, Spacing } from '@/constants/theme';
import { expiryState } from '@/domain/vehicle';
import { useComplianceCheck, useVehicleQueue } from '@/features/vehicles/hooks';
import { ExpiryBadge } from '@/features/vehicles/upload-slots';
import { VehicleStatusBadge, vehicleTitle } from '@/features/vehicles/vehicle-sections';
import { formatRelative } from '@/lib/format';
import type { VehicleQueueItem } from '@/services/vehicles';

type VehicleFilter =
  | 'review'
  | 'info_required'
  | 'renewals'
  | 'expiring'
  | 'approved'
  | 'expired'
  | 'suspended'
  | 'rejected'
  | 'not_submitted';

const FILTERS: { value: VehicleFilter; label: string; match: (v: VehicleQueueItem) => boolean }[] = [
  { value: 'review', label: 'To review', match: (v) => v.status === 'pending_verification' || v.status === 'under_review' },
  { value: 'info_required', label: 'Info requested', match: (v) => v.status === 'info_required' },
  { value: 'renewals', label: 'Renewals', match: (v) => v.documents.some((d) => d.pending_storage_path) },
  {
    value: 'expiring',
    label: 'Expiring ≤30 days',
    match: (v) => v.status === 'approved' && v.documents.some((d) => expiryState(d.expires_on) === 'expiring'),
  },
  { value: 'approved', label: 'Approved', match: (v) => v.status === 'approved' },
  { value: 'expired', label: 'Expired', match: (v) => v.status === 'expired' },
  { value: 'suspended', label: 'Suspended', match: (v) => v.status === 'suspended' },
  { value: 'rejected', label: 'Rejected', match: (v) => v.status === 'rejected' },
  { value: 'not_submitted', label: 'Not submitted', match: (v) => v.status === 'not_submitted' },
];

/** Dispatch: vehicle verification queue, expiry monitoring and records. */
export default function OpsVehicles() {
  const params = useLocalSearchParams<{ filter?: VehicleFilter }>();
  const queue = useVehicleQueue();
  const compliance = useComplianceCheck();
  const { width } = useWindowDimensions();
  const [filter, setFilter] = useState<VehicleFilter>(params.filter ?? 'review');
  const [search, setSearch] = useState('');
  const columns = width >= 900 ? 2 : 1;

  // Expire out-of-date vehicles and send reminders whenever dispatch opens the queue.
  const { mutate: runCompliance } = compliance;
  useEffect(() => {
    runCompliance(undefined, { onError: () => undefined });
  }, [runCompliance]);
  // A link such as the dashboard's "Documents expiring" tile switches the filter.
  const [linkedFilter, setLinkedFilter] = useState(params.filter);
  if (params.filter !== linkedFilter) {
    setLinkedFilter(params.filter);
    if (params.filter) setFilter(params.filter);
  }

  const all = useMemo(() => queue.data ?? [], [queue.data]);
  const list = useMemo(() => {
    const f = FILTERS.find((x) => x.value === filter)!;
    const q = search.trim().toLowerCase();
    return all
      .filter(f.match)
      .filter(
        (v) =>
          !q ||
          v.collector?.full_name.toLowerCase().includes(q) ||
          v.registration_number?.toLowerCase().includes(q) ||
          `${v.make ?? ''} ${v.model ?? ''}`.toLowerCase().includes(q),
      );
  }, [all, filter, search]);

  return (
    <Screen
      edges={[]}
      refreshing={queue.isRefetching}
      onRefresh={() => {
        queue.refetch();
        runCompliance(undefined, { onError: () => undefined });
      }}
      contentStyle={styles.wide}>
      <TextField label="Search" value={search} onChangeText={setSearch} placeholder="Collector name, plate or make" autoCorrect={false} returnKeyType="search" />
      <ChipGroup
        value={filter}
        onChange={setFilter}
        options={FILTERS.map((f) => ({ value: f.value, label: `${f.label} (${all.filter(f.match).length})` }))}
      />
      {queue.isPending ? (
        <SkeletonList count={3} />
      ) : queue.isError ? (
        <ErrorState error={queue.error} onRetry={queue.refetch} />
      ) : list.length === 0 ? (
        <EmptyState
          icon="truck-check-outline"
          title={search ? 'No matches' : 'Nothing here'}
          message={filter === 'review' ? 'No vehicles are waiting for review.' : 'No vehicles match this filter.'}
        />
      ) : (
        <View style={styles.grid}>
          {list.map((v, i) => (
            <View key={v.id} style={columns === 2 ? styles.half : styles.full}>
              <VehicleRow vehicle={v} index={i} />
            </View>
          ))}
        </View>
      )}
    </Screen>
  );
}

function VehicleRow({ vehicle: v, index }: { vehicle: VehicleQueueItem; index: number }) {
  const renewals = v.documents.filter((d) => d.pending_storage_path).length;
  const soonest = v.documents
    .map((d) => d.expires_on)
    .filter((x): x is string => !!x)
    .sort()[0];
  return (
    <Animated.View entering={FadeInDown.delay(Math.min(index, 8) * Motion.stagger).duration(Motion.base)}>
      <Card
        onPress={() => router.push({ pathname: '/vehicle-review/[id]', params: { id: v.id } })}
        accessibilityLabel={`${v.collector?.full_name ?? 'Collector'}, ${vehicleTitle(v)}, ${v.status}`}
        accessibilityHint="Opens the vehicle review">
        <View style={styles.row}>
          <Avatar name={v.collector?.full_name ?? '?'} />
          <View style={styles.flex}>
            <AppText variant="bodyStrong" numberOfLines={1}>
              {v.collector?.full_name ?? 'Unknown collector'}
            </AppText>
            <AppText variant="caption" numberOfLines={1}>
              {vehicleTitle(v)} · {VEHICLES[v.vehicle_type].label}
              {v.registration_number ? ` · ${v.registration_number}` : ''}
            </AppText>
          </View>
          <Icon name="chevron-right" size={20} color="textMuted" />
        </View>
        <View style={styles.badges}>
          <VehicleStatusBadge status={v.status} />
          {v.physical_inspection_required && (v.status === 'pending_verification' || v.status === 'under_review') ? (
            <Badge label="Physical inspection" tone="info" />
          ) : null}
          {renewals ? <Badge label={`${renewals} renewal${renewals > 1 ? 's' : ''} to review`} tone="warning" /> : null}
          {soonest && (v.status === 'approved' || v.status === 'expired') && expiryState(soonest) !== 'valid' ? <ExpiryBadge expiresOn={soonest} /> : null}
        </View>
        <AppText variant="caption">
          {v.submitted_at ? `Submitted ${formatRelative(v.submitted_at)}` : `Updated ${formatRelative(v.updated_at)}`}
        </AppText>
      </Card>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wide: { maxWidth: 1100 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three },
  full: { width: '100%' },
  half: { flexBasis: '48%', flexGrow: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  flex: { flex: 1, gap: 2 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
