import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  User,
  signInWithEmailAndPassword,
  signInWithCustomToken,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut as fbSignOut,
  sendPasswordResetEmail,
  onAuthStateChanged,
} from 'firebase/auth';
import { auth, googleProvider } from '../lib/firebase';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  signIn: (email: string, pass: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signInWithIdentityPass: (customToken: string) => Promise<void>;
  signUp: (email: string, pass: string) => Promise<void>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

async function syncAuthenticatedUser(currentUser: User) {
  try {
    const incomingCode = new URLSearchParams(window.location.search).get('ref');
    if (incomingCode && /^[A-HJ-NP-Z2-9]{8}$/i.test(incomingCode)) localStorage.setItem('scoutly_referral_code', incomingCode.toUpperCase());
    const token = await currentUser.getIdToken();
    const referralCode = localStorage.getItem('scoutly_referral_code') || new URLSearchParams(window.location.search).get('ref') || '';
    const response = await fetch('/api/leads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'sync-user', referralCode }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.warn('[Scoutly User Sync] Usuário autenticado, mas sincronização não foi concluída.');
    } else if (referralCode && result?.referralResult) {
      localStorage.removeItem('scoutly_referral_code');
    }
  } catch (error) {
    console.warn('[Scoutly User Sync] Falha não bloqueante:', error);
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    const incomingCode = new URLSearchParams(window.location.search).get('ref');
    if (incomingCode && /^[A-HJ-NP-Z2-9]{8}$/i.test(incomingCode)) {
      localStorage.setItem('scoutly_referral_code', incomingCode.toUpperCase());
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!user) return;

    void syncAuthenticatedUser(user);

    const heartbeat = window.setInterval(() => {
      void syncAuthenticatedUser(user);
    }, 30 * 60 * 1000);

    const onFocus = () => void syncAuthenticatedUser(user);
    window.addEventListener('focus', onFocus);

    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener('focus', onFocus);
    };
  }, [user?.uid]);

  const signIn = async (email: string, pass: string) => {
    await signInWithEmailAndPassword(auth, email, pass);
  };

  const signInWithGoogle = async () => {
    await signInWithPopup(auth, googleProvider);
  };

  const signInWithIdentityPass = async (customToken: string) => {
    await signInWithCustomToken(auth, customToken);
  };

  const signUp = async (email: string, pass: string) => {
    await createUserWithEmailAndPassword(auth, email, pass);
  };

  const signOut = async () => {
    await fbSignOut(auth);
  };

  const resetPassword = async (email: string) => {
    await sendPasswordResetEmail(auth, email);
  };

  return (
    <AuthContext.Provider
      value={{ user, loading, signIn, signInWithGoogle, signInWithIdentityPass, signUp, signOut, resetPassword }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
