import { AppButton } from '@/components/ui/common/AppButton';
import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

interface DeleteAccountModalProps {
  visible: boolean;
  onClose: () => void;
  // Resolves to an error message to show under the password field, or null once the account is deleted.
  onConfirm: (password: string) => Promise<string | null>;
}

// Confirmation sheet for permanently deleting the customer's account. The password is asked for
// again on purpose: it proves it is the owner at the keyboard, and Firebase needs a fresh sign-in
// before it lets an account be deleted anyway.
export default function DeleteAccountModal({ visible, onClose, onConfirm }: DeleteAccountModalProps) {
  const insets = useSafeAreaInsets();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Start clean every time the sheet opens, so an old password or error never lingers.
  useEffect(() => {
    if (visible) {
      setPassword('');
      setError(null);
      setLoading(false);
    }
  }, [visible]);

  const handleConfirm = async () => {
    if (loading) return;
    if (!password) {
      setError('Please enter your password.');
      return;
    }
    setLoading(true);
    setError(null);
    const message = await onConfirm(password);
    // On success the screen is replaced, so only a failure needs the sheet to stay interactive.
    if (message) {
      setError(message);
      setLoading(false);
    }
  };

  const handleClose = () => {
    if (!loading) onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={handleClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} className="flex-1">
        <View className="flex-1 bg-black/40 justify-end">
          <Pressable className="flex-1" onPress={handleClose} />
          <View className="bg-white rounded-t-xl px-5 pt-4" style={{ paddingBottom: insets.bottom + 32 }}>
            <View className="items-center pb-2">
              <View className="w-10 h-1 rounded-full bg-[#E0E0E0]" />
            </View>
            <View className="flex-row items-center justify-between mb-3">
              <Text className="text-[17px] font-bold text-[#1A1A1A]" style={{ fontFamily: 'Inter_700Bold' }}>
                Delete account
              </Text>
              <AppButton onPress={handleClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
                <Ionicons name="close" size={22} color="#999" />
              </AppButton>
            </View>

            <Text className="text-[#666] text-sm leading-5 mb-2" style={{ fontFamily: 'Inter_400Regular' }}>
              This permanently deletes your profile, vehicles, bookings and notifications. It can't be undone.
            </Text>
            <Text className="text-[#666] text-sm leading-5 mb-5" style={{ fontFamily: 'Inter_400Regular' }}>
              We keep payment records for our accounts, without your name or any other detail that links them to you.
            </Text>

            <Text className="text-[13px] text-[#1A1A1A] mb-2" style={{ fontFamily: 'Inter_500Medium' }}>
              Enter your password to confirm
            </Text>
            <TextInput
              value={password}
              onChangeText={(text) => {
                setPassword(text);
                if (error) setError(null);
              }}
              placeholder="Password"
              placeholderTextColor="#BDBDBD"
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!loading}
              className="bg-[#FAFAFA] rounded-lg px-4 py-3 text-[15px] text-[#1A1A1A]"
              style={{ fontFamily: 'Inter_400Regular' }}
            />
            {error ? (
              <Text className="text-[13px] leading-5 text-[#DC2626] mt-2" style={{ fontFamily: 'Inter_400Regular' }}>
                {error}
              </Text>
            ) : null}

            <View className="flex-row gap-3 mt-6">
              <AppButton
                className="flex-1 bg-[#FAFAFA] rounded-lg py-3 items-center"
                onPress={handleClose}
                disabled={loading}
              >
                <Text className="text-[#1E1E1E] font-semibold" style={{ fontFamily: 'Inter_600SemiBold' }}>
                  Cancel
                </Text>
              </AppButton>
              <AppButton
                className="flex-1 bg-[#DC2626] rounded-lg py-3 items-center"
                onPress={handleConfirm}
                disabled={loading}
              >
                <Text className="text-white font-bold" style={{ fontFamily: 'Inter_700Bold' }}>
                  {loading ? '...' : 'Delete account'}
                </Text>
              </AppButton>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
