/**
 * Firebase SDK Initialization (Mobile App)
 * 
 * Configures the mobile Firebase Client SDK connections:
 * 1. Configures auth, db (Firestore), and storage (Cloud Storage).
 * 2. Employs getReactNativePersistence combined with AsyncStorage to ensure that driver/supervisor 
 *    sessions remain active even if the application is closed or restarted.
 * 3. Gracefully guards initialization to support Expo hot reloading.
 */

import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, initializeAuth } from 'firebase/auth';
//@ts-ignore — getReactNativePersistence may be in different locations depending on Firebase version
import { getReactNativePersistence } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ENV } from '../config/env';

export const firebaseConfig = {
  apiKey: ENV.FIREBASE.API_KEY,
  authDomain: ENV.FIREBASE.AUTH_DOMAIN,
  projectId: ENV.FIREBASE.PROJECT_ID,
  storageBucket: ENV.FIREBASE.STORAGE_BUCKET,
  messagingSenderId: ENV.FIREBASE.MESSAGING_SENDER_ID,
  appId: ENV.FIREBASE.APP_ID,
};

// Initialize Firebase — handle duplicate app gracefully
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

// Initialize Auth with AsyncStorage persistence for React Native
let auth: ReturnType<typeof getAuth>;
try {
  auth = initializeAuth(app, {
    persistence: getReactNativePersistence(AsyncStorage),
  });
} catch {
  auth = getAuth(app);
}

export const db = getFirestore(app);
export const storage = getStorage(app);
export { auth };
export default app;
