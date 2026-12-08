import { Image } from 'expo-image';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/ui/icon';
import { AppText } from '@/components/ui/text';
import { Spacing } from '@/constants/theme';

/** Full-screen image viewer used for vehicle photos and document photos. */
export function ImagePreview({ uri, title, onClose }: { uri: string | null; title: string; onClose: () => void }) {
  return (
    <Modal visible={!!uri} animationType="fade" transparent onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.backdrop}>
        <SafeAreaView style={styles.fill}>
          <View style={styles.header}>
            <AppText variant="heading" style={styles.title} numberOfLines={1}>
              {title}
            </AppText>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close preview" hitSlop={12} style={styles.close}>
              <Icon name="close" size={26} color="onPrimary" />
            </Pressable>
          </View>
          {uri ? <Image source={{ uri }} style={styles.fill} contentFit="contain" accessibilityLabel={title} /> : null}
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.94)' },
  fill: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', padding: Spacing.three, gap: Spacing.three },
  title: { flex: 1, color: '#FFFFFF' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
