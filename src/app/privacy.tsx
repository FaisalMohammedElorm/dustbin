import { Card } from '@/components/ui/card';
import { Divider, InfoRow, Notice } from '@/components/ui/layout';
import { Screen } from '@/components/ui/screen';
import { AppText } from '@/components/ui/text';

/** Plain-language summary of what the app collects. Not a substitute for the company's legal privacy policy. */
export default function Privacy() {
  return (
    <Screen edges={['bottom']}>
      <AppText variant="body" color="textSecondary">
        DustBin Africa collects only what is needed to arrange and verify waste collections.
      </AppText>
      <Card>
        <InfoRow icon="account-outline" label="Account" value="Name, email, phone number and account type." />
        <Divider />
        <InfoRow icon="map-marker-outline" label="Location" value="Pickup address, and your device location only when you choose to pin it. Collectors' location is recorded at arrival and completion when they allow it." />
        <Divider />
        <InfoRow icon="camera-outline" label="Photos" value="Photos you add to a request and collection-proof photos. Stored privately; visible only to you, your collector and DustBin dispatch." />
        <Divider />
        <InfoRow icon="cash" label="Payments" value="Amounts and payment status. DustBin never asks for or stores Mobile Money PINs or card numbers." />
        <Divider />
        <InfoRow icon="truck-check-outline" label="Collector vehicles" value="Vehicle details, photos and documents (registration, insurance, roadworthiness) for verification. Stored privately and seen only by the collector and DustBin." />
        <Divider />
        <InfoRow icon="bell-outline" label="Notifications" value="A device address for push notifications, if you allow them. Notification text never includes names, phone numbers or addresses." />
        <Divider />
        <InfoRow icon="bug-outline" label="Diagnostics" value="Error reports when the app fails, with emails, phone numbers and tokens removed, to fix problems." />
      </Card>
      <Card>
        <InfoRow icon="eye-off-outline" label="Who sees what" value="Collectors see the area of open jobs, and your exact address and phone number only after accepting your pickup." />
      </Card>
      <Notice icon="file-document-outline">
        You can delete your account and personal data at any time from Profile → Delete account. For access requests or the
        full privacy policy, contact DustBin Africa via Help & support.
      </Notice>
    </Screen>
  );
}
