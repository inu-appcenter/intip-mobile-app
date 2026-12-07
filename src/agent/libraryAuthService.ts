import * as SecureStore from 'expo-secure-store';
import {
  createLibraryAuthService,
  type LibraryCredentials,
  type LibraryUserInfo,
} from '@inu-appcenter/inu-action-core';
import { PortalSecureStore, saveDeviceSecret } from './secureStore';

export type { LibraryCredentials, LibraryUserInfo };

const coreService = createLibraryAuthService({
  secretStore: {
    getItem: (key) => SecureStore.getItemAsync(key),
    setItem: (key, value) => saveDeviceSecret(key, value),
    removeItem: (key) => SecureStore.deleteItemAsync(key),
  },
  portalCredentialStore: PortalSecureStore,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 INTIP-Mobile',
});

export const LibraryAuthService = {
  ...coreService,
  clear: () => coreService.logout(),
};
