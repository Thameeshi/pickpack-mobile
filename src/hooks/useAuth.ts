/**
 * useAuth Hook — Mobile Authentication State Controller
 * 
 * This hook is used across the React Native mobile app to:
 * 1. Track the logged-in user session (Firebase User).
 * 2. Fetch and store the user's custom role profile (e.g. driver) from Firestore.
 * 3. Expose login, register, logout, and token refresh capabilities to components.
 */

import { useState, useEffect, useCallback } from 'react';
import { User } from 'firebase/auth';
import {
  onAuthStateChange, getCurrentUser, logoutUser,
  loginUser, registerUser,
} from '../services/authService';
import { UserProfile, UserRole } from '../types';

export function useAuth() {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);

  // Listen to Firebase Auth state changes (triggers on app load and sign-in/out)
  useEffect(() => {
    const unsubscribe = onAuthStateChange(async (firebaseUser) => {
      setUser(firebaseUser);
      if (firebaseUser) {
        try {
          // If the user exists, retrieve their profile details (such as role and approval status) from Firestore
          const p = await getCurrentUser();
          setProfile(p);
        } catch {
          setProfile(null);
        }
      } else {
        setProfile(null);
      }
      setLoading(false);
    });
    return unsubscribe;
  }, []);

  // Login handler
  const login = useCallback(async (email: string, password: string) => {
    setLoading(true);
    try {
      await loginUser(email, password);
    } finally {
      setLoading(false);
    }
  }, []);

  // Register handler
  const register = useCallback(async (
    email: string, password: string, name: string, phone: string,
    role: UserRole, extra?: Partial<UserProfile>
  ) => {
    setLoading(true);
    try {
      const p = await registerUser(email, password, name, phone, role, extra);
      // If a driver registered they will have a 'pending' status and need supervisor approval.
      // We log them out immediately so they cannot access the app before approval.
      if (p.status === 'pending') {
        await logoutUser();
      } else {
        setProfile(p);
      }
      return p;
    } finally {
      setLoading(false);
    }
  }, []);

  // Logout handler (clears session and state)
  const logout = useCallback(async () => {
    await logoutUser();
    setUser(null);
    setProfile(null);
  }, []);

  // Force-reloads user profile metadata from Firestore
  const refreshProfile = useCallback(async () => {
    if (user) {
      const p = await getCurrentUser();
      setProfile(p);
    }
  }, [user]);

  return { user, profile, loading, login, register, logout, refreshProfile };
}

