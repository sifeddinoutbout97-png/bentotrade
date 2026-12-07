/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { createContext, useContext, useEffect, useState } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from './supabase';
import { toast } from 'sonner';
import { isValidUuid, sanitizeText } from './validators';

export interface Profile {
  id: string;
  role: string | null;
  is_admin?: boolean | null;
  full_name: string | null;
  display_name: string | null;
  email?: string | null;
  avatar_url?: string | null;
  status?: string | null;
  plan?: string | null;
  created_at?: string;
  updated_at?: string;
}

export type AppUser = User & { displayName?: string };

interface AuthContextType {
  user: AppUser | null;
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  isLoading: boolean;
  isAdmin: boolean;
  isStaff: boolean;
  impersonatingUserId: string | null;
  initiateGhostMode: (id: string) => void;
  exitGhostMode: () => void;
  signInWithGoogle: () => Promise<any>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AppUser | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [impersonatingUserId, setImpersonatingUserId] = useState<string | null>(null);

  // Strict server-backed role resolution (never hardcoded emails on client)
  const isAdmin = Boolean(profile?.is_admin === true || profile?.role === 'admin');
  const isStaff = Boolean(isAdmin || profile?.role === 'moderator');

  const initiateGhostMode = (targetId: string) => {
    if (!isAdmin) {
      toast.error('Unauthorized: Admin role required for Ghost Protocol.');
      return;
    }
    if (!isValidUuid(targetId)) {
      toast.error('Invalid target user identifier.');
      return;
    }
    try {
      localStorage.setItem('bt_ghost_mode_id', targetId);
    } catch (e) {
      console.warn('Storage write failed:', e);
    }
    setImpersonatingUserId(targetId);
    toast.info('GHOST_PROTOCOL_ACTIVE', {
      description: 'Admin impersonation view active.',
    });
  };

  const exitGhostMode = () => {
    try {
      localStorage.removeItem('bt_ghost_mode_id');
    } catch (e) {
      console.warn('Storage remove failed:', e);
    }
    setImpersonatingUserId(null);
    toast.success('Standard session restored.');
  };

  const signInWithGoogle = async () => {
    try {
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/`,
        },
      });

      if (error) {
        throw error;
      }

      return data;
    } catch (error: any) {
      console.error('Supabase Google Sign-in error:', error);
      toast.error(error?.message || 'Google sign-in failed.');
      throw error;
    }
  };

  const syncUserAndProfile = async (currentUser: User | null) => {
    if (!currentUser) {
      setUser(null);
      setProfile(null);
      setImpersonatingUserId(null);
      try {
        localStorage.removeItem('bt_ghost_mode_id');
      } catch {
        // ignore
      }
      return;
    }

    const defaultName =
      sanitizeText(currentUser.user_metadata?.full_name || currentUser.user_metadata?.name, 80) ||
      sanitizeText(currentUser.email?.split('@')[0], 80) ||
      'Trader';

    const fallbackProfile: Profile = {
      id: currentUser.id,
      role: 'user',
      is_admin: false,
      full_name: defaultName,
      display_name: defaultName,
      status: 'active',
    };

    const appUser: AppUser = {
      ...currentUser,
      displayName: defaultName,
    };
    setUser(appUser);

    let resolvedProfile = fallbackProfile;
    try {
      const profilePromise = supabase
        .from('profiles')
        .select('*')
        .eq('id', currentUser.id)
        .single();

      const timeoutPromise = new Promise<{ data: any; error: any }>((resolve) =>
        setTimeout(() => resolve({ data: null, error: new Error('Profile query timeout') }), 2000)
      );

      const { data, error } = await Promise.race([profilePromise, timeoutPromise]);

      if (!error && data) {
        resolvedProfile = data as Profile;
      }
    } catch (e) {
      console.warn('Error reading Supabase profile:', e);
    }

    setProfile(resolvedProfile);

    // Only restore ghost mode if database confirms user is an admin
    const confirmedAdmin = Boolean(resolvedProfile.is_admin === true || resolvedProfile.role === 'admin');
    try {
      const storedImpersonation = localStorage.getItem('bt_ghost_mode_id');
      if (confirmedAdmin && storedImpersonation && isValidUuid(storedImpersonation)) {
        setImpersonatingUserId(storedImpersonation);
      } else {
        localStorage.removeItem('bt_ghost_mode_id');
        setImpersonatingUserId(null);
      }
    } catch {
      setImpersonatingUserId(null);
    }
  };

  useEffect(() => {
    let isMounted = true;

    try {
      localStorage.removeItem('bt_guest_session');
    } catch {
      // ignore
    }

    const checkSession = async () => {
      try {
        const sessionPromise = supabase.auth.getSession();
        const timeoutPromise = new Promise<{ data: { session: Session | null }; error: any }>((resolve) =>
          setTimeout(() => {
            resolve({ data: { session: null }, error: new Error('Session fetch timed out') });
          }, 2500)
        );

        const { data, error } = await Promise.race([sessionPromise, timeoutPromise]);
        if (error) {
          console.warn('Supabase initial session check note:', error.message || error);
        }

        let initialSession = data?.session || null;

        if (initialSession) {
          const nowInSec = Math.floor(Date.now() / 1000);
          if (initialSession.expires_at && initialSession.expires_at - nowInSec <= 15) {
            try {
              const { data: refreshData, error: refreshErr } = await supabase.auth.refreshSession();
              if (!refreshErr && refreshData?.session) {
                initialSession = refreshData.session;
              } else if (refreshErr) {
                initialSession = null;
                import('./supabase').then((m) => m.clearStaleAuthStorage().catch(() => {}));
              }
            } catch {
              initialSession = null;
              import('./supabase').then((m) => m.clearStaleAuthStorage().catch(() => {}));
            }
          }
        }

        if (isMounted) {
          setSession(initialSession);
          if (initialSession?.user) {
            await syncUserAndProfile(initialSession.user);
          } else {
            setUser(null);
            setProfile(null);
            setImpersonatingUserId(null);
          }
        }
      } catch (err) {
        console.warn('Supabase session initialization caught error:', err);
        if (isMounted) {
          setUser(null);
          setProfile(null);
          setImpersonatingUserId(null);
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    };

    checkSession();

    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (_event, newSession) => {
      if (!isMounted) return;
      setSession(newSession);
      try {
        if (newSession?.user) {
          await syncUserAndProfile(newSession.user);
        } else {
          setUser(null);
          setProfile(null);
          setImpersonatingUserId(null);
        }
      } catch (e) {
        console.warn('Error syncing profile on auth state change:', e);
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    });

    return () => {
      isMounted = false;
      subscription?.unsubscribe();
    };
  }, []);

  const signOut = async () => {
    try {
      localStorage.removeItem('bt_ghost_mode_id');
    } catch {
      // ignore
    }
    try {
      await supabase.auth.signOut();
    } catch (e: any) {
      console.warn('Supabase signOut error:', e?.message);
    }
    setUser(null);
    setSession(null);
    setProfile(null);
    setImpersonatingUserId(null);
    setLoading(false);
    toast.success('Signed out successfully.');
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        loading,
        isLoading: loading,
        isAdmin,
        isStaff,
        impersonatingUserId,
        initiateGhostMode,
        exitGhostMode,
        signInWithGoogle,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
