import { Card } from '@/components/ui/card';
import { Divider, InfoRow, Notice } from '@/components/ui/layout';
import { Screen } from '@/components/ui/screen';
import { AppText } from '@/components/ui/text';

/**
 * Plain-language service terms. The company's legal terms (once drafted by its
 * lawyers) should replace or link from this screen before store submission.
 */
export default function Terms() {
  return (
    <Screen edges={['bottom']}>
      <AppText variant="body" color="textSecondary">
        These terms explain how DustBin Africa works for customers, collectors and recycling partners.
      </AppText>
      <Card>
        <InfoRow icon="calendar-check-outline" label="Booking a pickup" value="Requests are free to place. The amount for a collection is confirmed by DustBin after it is done, and you only pay for collections that take place." />
        <Divider />
        <InfoRow icon="close-circle-outline" label="Cancelling" value="You can cancel without charge until your collector is on the way." />
        <Divider />
        <InfoRow icon="trash-can-outline" label="What we collect" value="Household, business and recyclable waste as described in the app. Hazardous, medical and chemical waste is not accepted." />
        <Divider />
        <InfoRow icon="account-hard-hat-outline" label="Collectors" value="Collectors must keep their account and vehicle verified, keep documents valid, and follow DustBin safety and conduct standards. Verification can be suspended if they are not met." />
        <Divider />
        <InfoRow icon="shield-check-outline" label="Your account" value="Keep your password private and your details accurate. You can delete your account at any time from your profile." />
        <Divider />
        <InfoRow icon="scale-balance" label="Fair use" value="Do not misuse the service, submit false information or harass other users. Accounts that do may be suspended." />
      </Card>
      <Notice icon="lifebuoy">Questions or disputes about a pickup? Contact DustBin Africa from Help & support.</Notice>
    </Screen>
  );
}
