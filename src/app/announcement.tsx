import { useMutation } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Notice } from '@/components/ui/layout';
import { OptionCard } from '@/components/ui/option-card';
import { ToggleRow } from '@/components/ui/rows';
import { Screen } from '@/components/ui/screen';
import { TextField } from '@/components/ui/text-field';
import { AppText } from '@/components/ui/text';
import { notify } from '@/lib/dialogs';
import { errorMessage } from '@/lib/format';
import { rpc } from '@/services/client';

const AUDIENCES = [
  { value: 'all', label: 'Everyone', icon: 'account-group-outline' },
  { value: 'customer', label: 'Customers', icon: 'home-outline' },
  { value: 'collector', label: 'Collectors', icon: 'account-hard-hat-outline' },
  { value: 'partner', label: 'Recycling partners', icon: 'recycle' },
] as const;

/** Dispatch sends an in-app and push announcement to a group of users. */
export default function Announcement() {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [audience, setAudience] = useState<(typeof AUDIENCES)[number]['value']>('all');
  const [important, setImportant] = useState(false);
  const send = useMutation({
    mutationFn: () =>
      rpc<{ recipients: number }>('send_announcement', { p_title: title, p_body: body, p_audience: audience, p_important: important }),
    onSuccess: (r) => {
      notify('Announcement sent', `Delivered to ${r.recipients} ${r.recipients === 1 ? 'person' : 'people'}.`);
      router.back();
    },
  });

  return (
    <Screen edges={['bottom']}>
      {send.error ? (
        <Notice tone="danger" icon="alert-circle-outline">
          {errorMessage(send.error)}
        </Notice>
      ) : null}
      <TextField label="Title" value={title} onChangeText={setTitle} maxLength={80} placeholder="e.g. Holiday collection times" />
      <TextField
        label="Message"
        value={body}
        onChangeText={setBody}
        maxLength={400}
        multiline
        hint={`${body.length}/400. Do not include personal details: it may show on lock screens.`}
      />
      <AppText variant="label">Send to</AppText>
      {AUDIENCES.map((a) => (
        <OptionCard key={a.value} icon={a.icon} title={a.label} selected={audience === a.value} onPress={() => setAudience(a.value)} />
      ))}
      <Card>
        <ToggleRow
          label="Important"
          detail="Also reaches people who turned off service announcements. Use only for service changes and safety notices."
          value={important}
          onChange={setImportant}
        />
      </Card>
      <Button
        title="Send announcement"
        icon="send-outline"
        disabled={title.trim().length < 3 || body.trim().length < 10}
        loading={send.isPending}
        onPress={() => send.mutate()}
      />
    </Screen>
  );
}
