import Constants from 'expo-constants';
import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';

import { BrandMark, TAGLINE } from '@/components/brand-mark';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Divider } from '@/components/ui/layout';
import { Avatar, MenuRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { AppText } from '@/components/ui/text';
import { COLLECTOR_STATUS, ROLE_INFO, VEHICLE_STATUS, VEHICLES } from '@/constants/labels';
import { Motion, Spacing } from '@/constants/theme';
import { formatGhanaPhone } from '@/domain/phone';
import { useAuth, useProfile } from '@/features/auth/auth-provider';
import { useCollectorProfile } from '@/features/collector/hooks';
import { useMyVehicle } from '@/features/vehicles/hooks';
import { confirm, notify } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';

/** Profile & settings hub for every role. */
export default function ProfileScreen() {
  const profile = useProfile();
  const { session, signOut } = useAuth();
  const [signingOut, setSigningOut] = useState(false);
  const isCollector = profile.role === 'collector';
  const collector = useCollectorProfile(isCollector ? profile.id : '');
  const vehicle = useMyVehicle(isCollector ? profile.id : '');

  async function onSignOut() {
    if (!(await confirm('Sign out?', 'You will need to sign in again to use DustBin Africa.', 'Sign out', true))) return;
    setSigningOut(true);
    try {
      await signOut();
    } catch (e) {
      notify('Could not sign out', errorMessage(e));
      setSigningOut(false);
    }
  }

  return (
    <Screen edges={[]}>
      <Animated.View entering={FadeInDown.duration(Motion.base)}>
        <Card>
          <View style={styles.identity}>
            <Avatar name={profile.full_name} size={60} />
            <View style={styles.flex}>
              <AppText variant="heading">{profile.full_name}</AppText>
              <AppText variant="caption">{formatGhanaPhone(profile.phone)}</AppText>
              <AppText variant="caption">{session?.user.email}</AppText>
            </View>
          </View>
          <View style={styles.badges}>
            <Badge label={ROLE_INFO[profile.role].label} tone="info" />
            {isCollector && collector.data ? (
              <Badge label={`Account: ${COLLECTOR_STATUS[collector.data.status].label}`} tone={COLLECTOR_STATUS[collector.data.status].tone} />
            ) : null}
            {isCollector && vehicle.data ? (
              <Badge label={`Vehicle: ${VEHICLE_STATUS[vehicle.data.status].label}`} tone={VEHICLE_STATUS[vehicle.data.status].tone} />
            ) : null}
          </View>
          {profile.organization_name ? <AppText variant="caption">{profile.organization_name}</AppText> : null}
        </Card>
      </Animated.View>

      <Card style={styles.menu}>
        <MenuRow icon="account-edit-outline" label="Edit profile" detail="Name, phone, organisation" onPress={() => router.push('/edit-profile')} />
        {profile.role === 'customer' ? (
          <>
            <Divider />
            <MenuRow icon="map-marker-star-outline" label="Saved addresses" onPress={() => router.push('/addresses')} />
            <Divider />
            <MenuRow icon="history" label="Pickup history" onPress={() => router.navigate('/customer/pickups')} />
          </>
        ) : null}
        {isCollector ? (
          <>
            <Divider />
            <MenuRow
              icon={vehicle.data ? VEHICLES[vehicle.data.vehicle_type].icon : 'truck-check-outline'}
              label="Vehicle verification"
              detail={
                vehicle.data
                  ? `${VEHICLES[vehicle.data.vehicle_type].label}${vehicle.data.registration_number ? ` · ${vehicle.data.registration_number}` : ''} · ${VEHICLE_STATUS[vehicle.data.status].label}`
                  : 'Submit your vehicle for verification'
              }
              onPress={() => router.push('/vehicle-verification')}
            />
            <Divider />
            <MenuRow
              icon="map-marker-radius-outline"
              label="Service area"
              detail={collector.data?.service_area ?? 'Where you usually collect'}
              onPress={() => router.push('/collector-details')}
            />
            <Divider />
            <MenuRow icon="recycle" label="Recycling drop-offs" onPress={() => router.navigate('/collector/dropoffs')} />
          </>
        ) : null}
        {profile.role === 'ops' || profile.role === 'partner' ? (
          <>
            <Divider />
            <MenuRow icon="bell-outline" label="Notifications" detail="Alerts and updates" onPress={() => router.push('/inbox')} />
          </>
        ) : null}
        {profile.role === 'ops' ? (
          <>
            <Divider />
            <MenuRow icon="bullhorn-outline" label="Send announcement" detail="Message customers, collectors or partners" onPress={() => router.push('/announcement')} />
          </>
        ) : null}
        <Divider />
        <MenuRow icon="bell-cog-outline" label="Notification preferences" detail="Push and in-app" onPress={() => router.push('/notification-settings')} />
      </Card>

      <Card style={styles.menu}>
        <MenuRow icon="lock-reset" label="Change password" onPress={() => router.push('/change-password')} />
        {profile.role !== 'ops' ? (
          <>
            <Divider />
            <MenuRow icon="account-remove-outline" label="Delete account" onPress={() => router.push('/delete-account')} />
          </>
        ) : null}
      </Card>

      <Card style={styles.menu}>
        <MenuRow icon="lifebuoy" label="Help & support" onPress={() => router.push('/help')} />
        <Divider />
        <MenuRow icon="shield-lock-outline" label="Privacy" onPress={() => router.push('/privacy')} />
        <Divider />
        <MenuRow icon="file-document-outline" label="Terms of service" onPress={() => router.push('/terms')} />
        <Divider />
        <MenuRow icon="logout" label={signingOut ? 'Signing out…' : 'Sign out'} destructive onPress={onSignOut} trailing={<View />} />
      </Card>

      <View style={styles.footer}>
        <BrandMark size="sm" />
        <AppText variant="caption">{TAGLINE}</AppText>
        <AppText variant="caption">
          Version {Constants.expoConfig?.version ?? '—'}
          {Constants.nativeBuildVersion ? ` (${Constants.nativeBuildVersion})` : ''}
        </AppText>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  identity: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  flex: { flex: 1, gap: 2 },
  badges: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
  menu: { paddingVertical: Spacing.one, paddingHorizontal: Spacing.one, gap: 0 },
  footer: { alignItems: 'center', gap: Spacing.one, marginTop: Spacing.three },
});
