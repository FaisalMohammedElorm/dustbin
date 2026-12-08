import { zodResolver } from '@hookform/resolvers/zod';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { FormTextField, PasswordField } from '@/components/ui/form-fields';
import { Notice } from '@/components/ui/layout';
import { PasswordStrength } from '@/components/ui/password-strength';
import { SuccessCheck } from '@/components/ui/success-check';
import { AppText } from '@/components/ui/text';
import { Spacing } from '@/constants/theme';
import { authErrorMessage } from '@/features/auth/auth-errors';
import { AuthScreen } from '@/features/auth/auth-layout';
import { useAuth } from '@/features/auth/auth-provider';
import {
  resetConfirmSchema,
  resetRequestSchema,
  type ResetConfirmValues,
  type ResetRequestValues,
} from '@/validation/schemas';

/** Seconds before another code can be requested (Supabase also rate-limits on the server). */
const RESEND_COOLDOWN = 60;

type Step = { name: 'request' } | { name: 'confirm'; email: string; sentAt: number } | { name: 'done' };

/**
 * Password recovery with a one-time code from email:
 * request → enter code + new password → success → sign in again.
 * Requires the Supabase "Reset password" email template to include {{ .Token }}
 * (see docs/setup.md). Responses never reveal whether an email is registered.
 */
export default function ForgotPassword() {
  const [step, setStep] = useState<Step>({ name: 'request' });

  if (step.name === 'done') return <DoneStep />;
  if (step.name === 'confirm') {
    return (
      <ConfirmStep
        email={step.email}
        sentAt={step.sentAt}
        onResent={() => setStep({ ...step, sentAt: Date.now() })}
        onRestart={() => setStep({ name: 'request' })}
        onDone={() => setStep({ name: 'done' })}
      />
    );
  }
  return <RequestStep onSent={(email) => setStep({ name: 'confirm', email, sentAt: Date.now() })} />;
}

function RequestStep({ onSent }: { onSent: (email: string) => void }) {
  const { requestPasswordReset } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const { control, handleSubmit, formState } = useForm<ResetRequestValues>({
    resolver: zodResolver(resetRequestSchema),
    defaultValues: { email: '' },
  });

  const onSubmit = handleSubmit(async ({ email }) => {
    setError(null);
    try {
      await requestPasswordReset(email);
      onSent(email.trim());
    } catch (e) {
      setError(authErrorMessage(e));
    }
  });

  return (
    <AuthScreen title="Reset your password" subtitle="Enter your account email and we'll send you a one-time code.">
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
        returnKeyType="send"
        onSubmitEditing={() => onSubmit()}
      />
      <Button title="Send code" onPress={onSubmit} loading={formState.isSubmitting} />
      <Button title="Back to sign in" variant="ghost" onPress={() => router.replace('/sign-in')} />
    </AuthScreen>
  );
}

function useCooldown(sentAt: number) {
  const remaining = () => Math.max(0, RESEND_COOLDOWN - Math.floor((Date.now() - sentAt) / 1000));
  const [left, setLeft] = useState(remaining);
  useEffect(() => {
    const tick = () => setLeft(Math.max(0, RESEND_COOLDOWN - Math.floor((Date.now() - sentAt) / 1000)));
    const id = setInterval(tick, 1000);
    const first = setTimeout(tick, 0);
    return () => {
      clearInterval(id);
      clearTimeout(first);
    };
  }, [sentAt]);
  return left;
}

function ConfirmStep({
  email,
  sentAt,
  onResent,
  onRestart,
  onDone,
}: {
  email: string;
  sentAt: number;
  onResent: () => void;
  onRestart: () => void;
  onDone: () => void;
}) {
  const { requestPasswordReset, completePasswordReset } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const cooldown = useCooldown(sentAt);
  const { control, handleSubmit, formState } = useForm<ResetConfirmValues>({
    resolver: zodResolver(resetConfirmSchema),
    defaultValues: { code: '', password: '', confirmPassword: '' },
  });
  const password = useWatch({ control, name: 'password' });

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    setInfo(null);
    try {
      await completePasswordReset(email, values.code, values.password);
      onDone();
    } catch (e) {
      setError(authErrorMessage(e));
    }
  });

  async function resend() {
    setError(null);
    setResending(true);
    try {
      await requestPasswordReset(email);
      setInfo('A new code is on its way. Use the latest code you receive.');
      onResent();
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setResending(false);
    }
  }

  return (
    <AuthScreen title="Enter your code" subtitle={`If an account exists for ${email}, we sent it a code. It may take a minute to arrive.`}>
      {error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {error}
        </Notice>
      ) : info ? (
        <Notice tone="success" icon="email-fast-outline">
          {info}
        </Notice>
      ) : null}
      <FormTextField
        control={control}
        name="code"
        label="Code from email"
        keyboardType="number-pad"
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        maxLength={8}
        placeholder="6-digit code"
      />
      <PasswordField control={control} name="password" label="New password" autoComplete="new-password" textContentType="newPassword" />
      <PasswordStrength value={password} />
      <PasswordField control={control} name="confirmPassword" label="Confirm new password" autoComplete="new-password" textContentType="newPassword" />
      <Button title="Set new password" onPress={onSubmit} loading={formState.isSubmitting} />
      <View style={styles.row}>
        <Button
          title={cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
          variant="ghost"
          size="sm"
          disabled={cooldown > 0 || formState.isSubmitting}
          loading={resending}
          onPress={resend}
        />
        <Button title="Use a different email" variant="ghost" size="sm" onPress={onRestart} disabled={formState.isSubmitting} />
      </View>
    </AuthScreen>
  );
}

function DoneStep() {
  return (
    <AuthScreen title="Password updated" subtitle="Your account is secure again." back={false}>
      <View style={styles.done}>
        <SuccessCheck />
        <AppText variant="heading" align="center">
          Your password has been changed
        </AppText>
        <AppText variant="body" color="textSecondary" align="center">
          For your security we signed you out on every device. Sign in with your new password to continue.
        </AppText>
      </View>
      <Button title="Back to sign in" onPress={() => router.replace('/sign-in')} />
    </AuthScreen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: Spacing.two },
  done: { alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.two },
});
