import { zodResolver } from '@hookform/resolvers/zod';
import { router } from 'expo-router';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';

import { Button } from '@/components/ui/button';
import { PasswordField } from '@/components/ui/form-fields';
import { Notice } from '@/components/ui/layout';
import { PasswordStrength } from '@/components/ui/password-strength';
import { Screen } from '@/components/ui/screen';
import { AppText } from '@/components/ui/text';
import { authErrorMessage } from '@/features/auth/auth-errors';
import { useAuth } from '@/features/auth/auth-provider';
import { notify } from '@/lib/dialogs';
import { changePasswordSchema, type ChangePasswordValues } from '@/validation/schemas';

export default function ChangePassword() {
  const { changePassword } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const { control, handleSubmit, formState } = useForm<ChangePasswordValues>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: '', password: '', confirmPassword: '' },
  });
  const password = useWatch({ control, name: 'password' });

  const onSubmit = handleSubmit(async (v) => {
    setError(null);
    try {
      await changePassword(v.currentPassword, v.password);
      notify('Password changed', 'Your password was updated and other devices were signed out.');
      router.back();
    } catch (e) {
      setError(authErrorMessage(e));
    }
  });

  return (
    <Screen edges={['bottom']}>
      <AppText variant="body" color="textSecondary">
        Enter your current password, then choose a new one. Other devices signed in to your account will be signed out.
      </AppText>
      {error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {error}
        </Notice>
      ) : null}
      <PasswordField control={control} name="currentPassword" label="Current password" autoComplete="current-password" textContentType="password" />
      <PasswordField control={control} name="password" label="New password" autoComplete="new-password" textContentType="newPassword" />
      <PasswordStrength value={password} />
      <PasswordField control={control} name="confirmPassword" label="Confirm new password" autoComplete="new-password" textContentType="newPassword" />
      <Button title="Change password" onPress={onSubmit} loading={formState.isSubmitting} />
    </Screen>
  );
}
