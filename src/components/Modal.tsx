import { useEffect, useRef } from 'react';
import { Modal as RNModal, Platform, type ModalProps } from 'react-native';

import { addBackListener } from '@/lib/backHandler';

// React Native's Modal, plus: on web, the back button closes it (calls
// onRequestClose) instead of falling through to the page and closing the
// PWA. Native Modal already does this itself.
export function Modal(props: ModalProps) {
  const { visible = true, onRequestClose } = props;
  const closeRef = useRef(onRequestClose);
  useEffect(() => {
    closeRef.current = onRequestClose;
  }, [onRequestClose]);

  useEffect(() => {
    if (Platform.OS !== 'web' || !visible) return;
    return addBackListener(() => {
      closeRef.current?.({} as never);
      return true;
    });
  }, [visible]);

  return <RNModal {...props} />;
}
