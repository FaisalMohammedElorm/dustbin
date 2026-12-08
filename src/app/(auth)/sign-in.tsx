import { zodResolver } from '@hookform/resolvers/zod';
import { Link } from 'expo-router';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { FormTextField, PasswordField } from '@/components/ui/form-fields';
import { Notice } from '@/components/ui/layout';
import { AppText } from '@/components/ui/text';
import { Spacing } from '@/constants/theme';
import { AuthScreen, AuthSwitch } from '@/features/auth/auth-layout';
import { useAuth } from '@/features/auth/auth-provider';
import { authErrorMessage } from '@/features/auth/auth-errors';
import { signInSchema, type SignInValues } from '@/validation/schemas';

export default function SignIn() {
  const { signIn } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const { control, handleSubmit, formState } = useForm<SignInValues>({
    resolver: zodResolver(signInSchema),
    defaultValues: { email: '', password: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    try {
      await signIn(values.email, values.password);
      // The root navigator routes the user once the session changes.
    } catch (e) {
      setError(authErrorMessage(e));
    }
  });

  return (
    <AuthScreen
      title="Welcome back"
      subtitle="Sign in to book pickups and manage your jobs."
      footer={
        <AuthSwitch prompt="New to DustBin Africa?">
          <Link href="/sign-up" replace accessibilityRole="link">
            <AppText variant="bodyStrong" color="primary">
              Create an account
            </AppText>
          </Link>
        </AuthSwitch>
      }>
      {error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {error}
        </Notice>
      ) : null}

      <FormTextField
        control={control}
        name="email"
        label="Email"
        autoCapitalize="none"
        autoComplete="email"
        keyboardType="email-address"
        textContentType="emailAddress"
        placeholder="you@example.com"
        returnKeyType="next"
      />
      <PasswordField
        control={control}
        name="password"
        label="Password"
        autoComplete="current-password"
        textContentType="password"
        returnKeyType="go"
        onSubmitEditing={() => onSubmit()}
      />

      <View style={styles.forgot}>
        <Link href="/forgot-password" accessibilityRole="link">
          <AppText variant="label" color="primary">
            Forgot password?
          </AppText>
        </Link>
      </View>

      <Button title="Sign in" onPress={onSubmit} loading={formState.isSubmitting} />
    </AuthScreen>
  );
}

const styles = StyleSheet.create({
  forgot: { alignItems: 'flex-end', marginTop: -Spacing.two },
});
