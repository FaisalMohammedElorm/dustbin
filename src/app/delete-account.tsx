import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Divider, InfoRow, Notice } from '@/components/ui/layout';
import { Screen } from '@/components/ui/screen';
import { TextField } from '@/components/ui/text-field';
import { AppText } from '@/components/ui/text';
import { useAuth, useProfile } from '@/features/auth/auth-provider';
import { confirm } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';

/** In-app account deletion (required by the App Store and Google Play). */
export default function DeleteAccount() {
  const profile = useProfile();
  const { deleteAccount } = useAuth();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const ready = typed.trim().toUpperCase() === 'DELETE';

  async function onDelete() {
    if (!(await confirm('Delete your account?', 'This cannot be undone.', 'Delete account', true))) return;
    setError(null);
    setDeleting(true);
    try {
      await deleteAccount();
      // Signed out: the root navigator returns to the welcome screen.
    } catch (e) {
      setError(errorMessage(e));
      setDeleting(false);
    }
  }

  return (
    <Screen edges={['bottom']}>
      <AppText variant="body" color="textSecondary">
        Deleting your account signs you out everywhere and permanently removes your personal details.
      </AppText>
      <Card>
        <InfoRow icon="account-remove-outline" label="Removed" value="Your name, phone number, saved addresses, notifications and devices." />
        {profile.role === 'collector' ? (
          <>
            <Divider />
            <InfoRow icon="truck-remove-outline" label="Vehicle records" value="Your vehicle details, photos and documents are deleted." />
          </>
        ) : null}
        <Divider />
        <InfoRow
          icon="file-document-outline"
          label="Kept without your name"
          value="Pickup, payment and payout records, which DustBin must keep for accounting. They are no longer linked to your name."
        />
      </Card>
      <Notice tone="warning" icon="alert-outline">
        Open pickups must be finished or cancelled first. You can create a new account later with the same email.
      </Notice>
      {error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {error}
        </Notice>
      ) : null}
      <TextField label="Type DELETE to confirm" value={typed} onChangeText={setTyped} autoCapitalize="characters" autoCorrect={false} />
      <Button title="Delete my account" variant="danger" disabled={!ready} loading={deleting} onPress={onDelete} />
    </Screen>
  );
}
