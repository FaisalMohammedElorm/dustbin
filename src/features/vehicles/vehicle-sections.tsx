import { StyleSheet, View } from 'react-native';
import Animated, { FadeIn } from 'react-native-reanimated';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Collapsible } from '@/components/ui/collapsible';
import { Icon } from '@/components/ui/icon';
import { Divider, InfoRow } from '@/components/ui/layout';
import { ProgressBar } from '@/components/ui/progress-bar';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { AppText } from '@/components/ui/text';
import { VEHICLE_STATUS, VEHICLES, vehicleEventLabel } from '@/constants/labels';
import { Brand, Motion, Radius, Spacing } from '@/constants/theme';
import { applicationProgress, type OperateBlock } from '@/domain/vehicle';
import { useVehicleEvents } from '@/features/vehicles/hooks';
import { useTheme } from '@/hooks/use-theme';
import { formatDateTime } from '@/lib/format';
import type { Vehicle, VehicleWithFiles } from '@/types/models';

export function VehicleStatusBadge({ status }: { status: Vehicle['status'] }) {
  return <Badge label={VEHICLE_STATUS[status].label} tone={VEHICLE_STATUS[status].tone} />;
}

export function vehicleTitle(v: Pick<Vehicle, 'make' | 'model' | 'vehicle_type'>) {
  const name = [v.make, v.model].filter(Boolean).join(' ');
  return name || VEHICLES[v.vehicle_type].label;
}

/** Navy hero summarising where an application stands and what happens next. */
export function VehicleStatusHero({ vehicle }: { vehicle: VehicleWithFiles }) {
  const status = VEHICLE_STATUS[vehicle.status];
  const progress = applicationProgress(vehicle);
  const showProgress = vehicle.status === 'not_submitted' || vehicle.status === 'info_required' || vehicle.status === 'rejected';
  return (
    <Animated.View entering={FadeIn.duration(Motion.slow)} style={styles.hero}>
      <View style={styles.heroTop}>
        <View style={styles.heroIcon}>
          <Icon name={VEHICLES[vehicle.vehicle_type].icon} size={26} color="onPrimary" />
        </View>
        <View style={styles.flex}>
          <AppText variant="heading" style={styles.white} numberOfLines={1}>
            {vehicleTitle(vehicle)}
          </AppText>
          <AppText variant="caption" style={styles.muted}>
            {VEHICLES[vehicle.vehicle_type].label}
            {vehicle.registration_number ? ` · ${vehicle.registration_number}` : ''}
          </AppText>
        </View>
      </View>
      <View style={styles.heroStatus}>
        <VehicleStatusBadge status={vehicle.status} />
      </View>
      <AppText variant="body" style={styles.white}>
        {status.description}
      </AppText>
      {showProgress ? (
        <View style={styles.heroProgress}>
          <ProgressBar value={progress.done / progress.total} label="Application progress" color="success" />
          <AppText variant="caption" style={styles.muted}>
            {progress.done} of {progress.total} requirements complete
          </AppText>
        </View>
      ) : null}
    </Animated.View>
  );
}

export function VehicleDetailsCard({ vehicle }: { vehicle: Vehicle }) {
  return (
    <Card>
      <InfoRow icon={VEHICLES[vehicle.vehicle_type].icon} label="Vehicle type" value={VEHICLES[vehicle.vehicle_type].label} />
      <Divider />
      <InfoRow icon="car-info" label="Make and model" value={[vehicle.make, vehicle.model].filter(Boolean).join(' ') || '—'} />
      <Divider />
      <InfoRow icon="card-text-outline" label="Registration number" value={vehicle.registration_number ?? '—'} />
      <Divider />
      <View style={styles.pair}>
        <View style={styles.flex}>
          <InfoRow icon="calendar" label="Year" value={vehicle.year_of_manufacture ? String(vehicle.year_of_manufacture) : '—'} />
        </View>
        <View style={styles.flex}>
          <InfoRow icon="palette-outline" label="Colour" value={vehicle.colour ?? '—'} />
        </View>
      </View>
    </Card>
  );
}

/** Restriction explanation for the collector home screen. */
export function VerificationBanner({ block, onPress }: { block: OperateBlock; onPress: () => void }) {
  const theme = useTheme();
  const bg = { info: theme.infoSoft, warning: theme.warningSoft, danger: theme.dangerSoft }[block.tone];
  return (
    <View style={[styles.banner, { backgroundColor: bg }]} accessibilityRole="alert">
      <View style={styles.bannerTop}>
        <Icon name={block.tone === 'danger' ? 'shield-alert-outline' : 'shield-car'} size={22} color={block.tone} />
        <View style={styles.flex}>
          <AppText variant="bodyStrong">{block.title}</AppText>
          <AppText variant="caption" color="text">
            {block.message}
          </AppText>
        </View>
      </View>
      <Button
        title={block.action === 'apply' ? 'Continue verification' : block.action === 'support' ? 'Contact support' : 'View verification'}
        size="md"
        variant={block.action === 'apply' ? 'primary' : 'outline'}
        icon={block.action === 'support' ? 'lifebuoy' : 'shield-car'}
        onPress={onPress}
      />
    </View>
  );
}

/** Audit trail of an application (collector sees their own; dispatch sees all). */
export function VehicleHistory({ vehicleId, initiallyOpen }: { vehicleId: string; initiallyOpen?: boolean }) {
  const events = useVehicleEvents(vehicleId);
  const theme = useTheme();
  return (
    <Card>
      <Collapsible
        title="Verification history"
        icon="history"
        summary={events.data ? `${events.data.length} event${events.data.length === 1 ? '' : 's'}` : undefined}
        initiallyOpen={initiallyOpen}>
        {events.isPending ? (
          <Skeleton height={60} />
        ) : events.isError ? (
          <ErrorState error={events.error} onRetry={events.refetch} />
        ) : (
          events.data.map((e) => (
            <View key={e.id} style={[styles.event, { borderLeftColor: theme.border }]}>
              <AppText variant="label">{vehicleEventLabel(e.action)}</AppText>
              {e.reason ? (
                <AppText variant="caption" color="text">
                  {e.reason}
                </AppText>
              ) : null}
              <AppText variant="caption">
                {formatDateTime(e.created_at)}
                {e.actor ? ` · ${e.actor.role === 'ops' ? `DustBin (${e.actor.full_name})` : e.actor.full_name}` : ' · DustBin'}
              </AppText>
            </View>
          ))
        )}
      </Collapsible>
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, gap: 2 },
  white: { color: Brand.white },
  muted: { color: '#C9D6E3' },
  hero: { backgroundColor: Brand.navy, borderRadius: Radius.xl, padding: Spacing.three + 4, gap: Spacing.two + 4 },
  heroTop: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  heroIcon: { width: 48, height: 48, borderRadius: Radius.md, backgroundColor: Brand.green, alignItems: 'center', justifyContent: 'center' },
  heroStatus: { flexDirection: 'row' },
  heroProgress: { gap: Spacing.one },
  pair: { flexDirection: 'row', gap: Spacing.three },
  banner: { borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.three },
  bannerTop: { flexDirection: 'row', gap: Spacing.two + 4, alignItems: 'flex-start' },
  event: { borderLeftWidth: 2, paddingLeft: Spacing.three, paddingVertical: Spacing.one, gap: 2 },
});
