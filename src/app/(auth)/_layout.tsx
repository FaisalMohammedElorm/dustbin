import { Stack } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { Brand } from '@/constants/theme';
import { AuthBackground } from '@/features/auth/auth-layout';

/**
 * The background photo lives here, behind the stack, so it stays put while
 * screens fade between sign in, sign up and password recovery. Each screen draws
 * its own back control (see AuthScreen), so the native header is hidden.
 */
export default function AuthLayout() {
  return (
    <View style={styles.root}>
      <AuthBackground />
      <Stack
        screenOptions={{
          headerShown: false,
          animation: 'fade',
          contentStyle: styles.transparent,
        }}>
        <Stack.Screen name="welcome" />
        <Stack.Screen name="sign-in" />
        <Stack.Screen name="sign-up" />
        <Stack.Screen name="forgot-password" />
      </Stack>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Brand.navy },
  transparent: { backgroundColor: 'transparent' },
});
