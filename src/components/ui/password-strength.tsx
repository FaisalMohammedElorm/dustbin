import { StyleSheet, View } from 'react-native';

import { Icon } from '@/components/ui/icon';
import { AppText } from '@/components/ui/text';
import { Radius, Spacing } from '@/constants/theme';
import { passwordChecks, passwordStrength } from '@/domain/password';
import { useTheme } from '@/hooks/use-theme';

const LEVELS = [
  { label: 'Too weak', color: 'danger' },
  { label: 'Weak', color: 'danger' },
  { label: 'Fair', color: 'warning' },
  { label: 'Good', color: 'primary' },
  { label: 'Strong', color: 'primary' },
] as const;

/** Live requirement checklist and strength meter shown under a new-password field. */
export function PasswordStrength({ value }: { value: string }) {
  const theme = useTheme();
  const checks = passwordChecks(value);
  const score = passwordStrength(value);
  const level = LEVELS[score];

  return (
    <View style={styles.wrapper} accessible accessibilityLabel={`Password strength: ${value ? level.label : 'not entered'}`}>
      <View style={styles.bar}>
        {[1, 2, 3, 4].map((i) => (
          <View
            key={i}
            style={[styles.segment, { backgroundColor: value && i <= score ? theme[level.color] : theme.border }]}
          />
        ))}
        {value ? (
          <AppText variant="caption" color={level.color} style={styles.label}>
            {level.label}
          </AppText>
        ) : null}
      </View>
      <View style={styles.checks}>
        {checks.map((c) => (
          <View key={c.label} style={styles.check}>
            <Icon name={c.met ? 'check-circle' : 'circle-outline'} size={16} color={c.met ? 'primary' : 'textMuted'} />
            <AppText variant="caption" color={c.met ? 'text' : 'textSecondary'}>
              {c.label}
            </AppText>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { gap: Spacing.two, marginTop: -Spacing.one },
  bar: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one },
  segment: { flex: 1, height: 4, borderRadius: Radius.pill },
  label: { minWidth: 64, textAlign: 'right' },
  checks: { flexDirection: 'row', flexWrap: 'wrap', columnGap: Spacing.three, rowGap: Spacing.one },
  check: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one },
});
