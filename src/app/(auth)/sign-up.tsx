import { zodResolver } from '@hookform/resolvers/zod';
import { Link, router } from 'expo-router';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';

import { Button } from '@/components/ui/button';
import { FormTextField, PasswordField } from '@/components/ui/form-fields';
import { Notice } from '@/components/ui/layout';
import { PasswordStrength } from '@/components/ui/password-strength';
import { EmptyState } from '@/components/ui/states';
import { AppText } from '@/components/ui/text';
import { authErrorMessage } from '@/features/auth/auth-errors';
import { AuthScreen, AuthSwitch } from '@/features/auth/auth-layout';
import { useAuth } from '@/features/auth/auth-provider';
import { signUpSchema, type SignUpValues } from '@/validation/schemas';

export default function SignUp() {
  const { signUp } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const [confirmEmail, setConfirmEmail] = useState<string | null>(null);
  const { control, handleSubmit, formState } = useForm<SignUpValues>({
    resolver: zodResolver(signUpSchema),
    defaultValues: { email: '', password: '', confirmPassword: '' },
  });
  const password = useWatch({ control, name: 'password' });

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    try {
      const { needsConfirmation } = await signUp(values.email, values.password);
      if (needsConfirmation) setConfirmEmail(values.email.trim());
    } catch (e) {
      setError(authErrorMessage(e));
    }
  });

  if (confirmEmail) {
    return (
      <AuthScreen title="Almost there" subtitle="Confirm your email to finish creating your account.">
        <EmptyState
          icon="email-check-outline"
          title="Check your email"
          message={`We sent a confirmation link to ${confirmEmail}. Open it, then sign in to finish setting up your account.`}
          actionLabel="Go to sign in"
          onAction={() => router.replace('/sign-in')}
        />
      </AuthScreen>
    );
  }

  return (
    <AuthScreen
      title="Create your account"
      subtitle="Customers, collectors and recycling partners all start here."
      footer={
        <AuthSwitch prompt="Already registered?">
          <Link href="/sign-in" replace accessibilityRole="link">
            <AppText variant="bodyStrong" color="primary">
              Sign in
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
      />
      <PasswordField control={control} name="password" label="Password" autoComplete="new-password" textContentType="newPassword" />
      <PasswordStrength value={password} />
      <PasswordField control={control} name="confirmPassword" label="Confirm password" autoComplete="new-password" textContentType="newPassword" />

      <Button title="Create account" onPress={onSubmit} loading={formState.isSubmitting} />

      <AppText variant="caption" align="center">
        By continuing you agree to the DustBin Africa Terms and to us collecting the details needed to arrange pickups. You can
        read both under Privacy and Terms in your profile.
      </AppText>
    </AuthScreen>
  );
}
