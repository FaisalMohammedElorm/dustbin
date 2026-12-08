import { Image } from 'expo-image';
import { router } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import type { ReactNode } from 'react';
import {
  Dimensions,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BrandMark } from '@/components/brand-mark';
import { Icon } from '@/components/ui/icon';
import { AppText } from '@/components/ui/text';
import { Brand, Elevation, Motion, Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

// Photo by Ruben Mavarez on Unsplash, resized to 1080 px wide for the bundle
// (source kept at assets/images/ruben-mavarez-vbxRDheNju0-unsplash.jpg).
const BACKGROUND = require('@/assets/images/auth-background.jpg');

/** Widest the auth card grows on tablets and web, so forms stay comfortable to scan. */
const CARD_MAX_WIDTH = 480;

/**
 * Full-screen photo behind every auth screen. Rendered once by the (auth) layout,
 * so it never reloads or flickers while moving between sign in, sign up and reset.
 * It is sized to the device screen rather than the (keyboard-resizable) window, so
 * the crop stays fixed when the keyboard opens.
 */
export function AuthBackground() {
  const { width } = useWindowDimensions();
  const height = Math.max(Dimensions.get('window').height, Dimensions.get('screen').height);

  return (
    <View style={styles.backgroundRoot} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Image
        source={BACKGROUND}
        style={{ width, height }}
        contentFit="cover"
        contentPosition="center"
        cachePolicy="memory-disk"
        priority="high"
        transition={0}
      />
      {/* Navy wash: stronger at the top (white brand + title over a bright sky) and a
          touch at the bottom, light through the middle so the photo still reads. */}
      <View style={[StyleSheet.absoluteFill, styles.overlay]} />
    </View>
  );
}

type AuthScreenProps = {
  title: string;
  subtitle?: string;
  children: ReactNode;
  /** Shown under the card (e.g. "New to DustBin Africa? Create an account"). */
  footer?: ReactNode;
  /** Show the back control (screens reached from another auth screen). */
  back?: boolean;
};

/**
 * Shared shell for sign in, sign up and password recovery: brand and heading on
 * the photo, the form on the standard surface card (same inputs and buttons as
 * the rest of the app), scrollable and keyboard-aware on small screens.
 */
export function AuthScreen({ title, subtitle, children, footer, back = true }: AuthScreenProps) {
  const theme = useTheme();

  return (
    <SafeAreaView style={styles.fill} edges={['top', 'bottom', 'left', 'right']}>
      <StatusBar style="light" />
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          showsVerticalScrollIndicator={false}>
          <View style={styles.column}>
            <View style={styles.topBar}>
              {back ? (
                <Pressable
                  onPress={() => (router.canGoBack() ? router.back() : router.replace('/welcome'))}
                  accessibilityRole="button"
                  accessibilityLabel="Go back"
                  hitSlop={8}
                  style={({ pressed }) => [styles.backButton, pressed && styles.pressed]}>
                  <Icon name="arrow-left" size={22} color="onPrimary" />
                </Pressable>
              ) : null}
            </View>

            <Animated.View entering={FadeInDown.duration(Motion.base)} style={styles.header}>
              <BrandMark size="md" inverted />
              <AppText variant="display" style={styles.onPhoto} accessibilityRole="header">
                {title}
              </AppText>
              {subtitle ? (
                <AppText variant="body" style={styles.onPhotoSoft}>
                  {subtitle}
                </AppText>
              ) : null}
            </Animated.View>

            <Animated.View
              entering={FadeInDown.duration(Motion.base).delay(Motion.stagger)}
              style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
              {children}
            </Animated.View>

            {footer ? <View style={[styles.footer, { backgroundColor: theme.surface }]}>{footer}</View> : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** "Question? Action" row used under the card to switch between auth screens. */
export function AuthSwitch({ prompt, children }: { prompt: string; children: ReactNode }) {
  return (
    <View style={styles.switch}>
      <AppText variant="body" color="textSecondary">
        {prompt}
      </AppText>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  backgroundRoot: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', backgroundColor: Brand.navy },
  overlay: {
    backgroundImage:
      'linear-gradient(180deg, rgba(16, 36, 58, 0.72) 0%, rgba(16, 36, 58, 0.38) 38%, rgba(16, 36, 58, 0.22) 62%, rgba(16, 36, 58, 0.5) 100%)',
  },
  scroll: { flexGrow: 1, paddingHorizontal: Spacing.three, paddingBottom: Spacing.four },
  column: { flexGrow: 1, width: '100%', maxWidth: CARD_MAX_WIDTH, alignSelf: 'center', gap: Spacing.three },
  topBar: { minHeight: 44, justifyContent: 'center', marginTop: Spacing.one },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(16, 36, 58, 0.45)',
  },
  pressed: { opacity: 0.7 },
  // Pushes the card towards the lower part of tall screens, over the darker street.
  header: { gap: Spacing.two, marginTop: 'auto', paddingTop: Spacing.three, paddingBottom: Spacing.one },
  onPhoto: { color: Brand.white, textShadowColor: 'rgba(0, 0, 0, 0.25)', textShadowRadius: 6 },
  onPhotoSoft: { color: 'rgba(255, 255, 255, 0.92)', textShadowColor: 'rgba(0, 0, 0, 0.25)', textShadowRadius: 6 },
  card: {
    borderRadius: Radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: Spacing.four,
    gap: Spacing.three,
    ...Elevation.lg,
  },
  footer: { borderRadius: Radius.pill, paddingVertical: Spacing.two + 2, paddingHorizontal: Spacing.three, alignSelf: 'center' },
  switch: { flexDirection: 'row', gap: Spacing.one + 2, justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap' },
});
