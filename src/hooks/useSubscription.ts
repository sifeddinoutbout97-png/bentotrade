import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import {
  SubscriptionTier,
  BillingCycle,
  UserSubscriptionState,
  SubscriptionStatus,
} from '../types/subscription';
import { TIER_LIMITS, canExecuteAiPrompt } from '../utils/tierGuard';
import { toast } from 'sonner';

const calculateTrialPeriod = () => {
  const trialEnds = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return {
    trialEndsAt: trialEnds.toISOString(),
    daysRemainingInTrial: 7,
  };
};

const defaultTrial = calculateTrialPeriod();

const DEFAULT_SUB_STATE: UserSubscriptionState = {
  currentTier: 'pro',
  billingCycle: 'monthly',
  quotaUsed: 0,
  quotaTotal: 250,
  renewsAt: defaultTrial.trialEndsAt,
  status: 'trialing',
  trialEndsAt: defaultTrial.trialEndsAt,
  daysRemainingInTrial: defaultTrial.daysRemainingInTrial,
};

export function useSubscription() {
  const [subState, setSubState] = useState<UserSubscriptionState>(DEFAULT_SUB_STATE);
  const [isPricingModalOpen, setIsPricingModalOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  // Load authoritative subscription metadata from Supabase profiles table (not tamperable localStorage)
  useEffect(() => {
    let isMounted = true;

    async function syncCloudSubscription() {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const user = session?.user;
        if (!user || !isMounted) return;

        const { data: profile, error } = await supabase
          .from('profiles')
          .select('subscription_tier, subscription_status, quota_used, quota_total, billing_cycle, created_at')
          .eq('id', user.id)
          .maybeSingle();

        if (!error && profile && isMounted) {
          const tier = (profile.subscription_tier as SubscriptionTier) || 'pro';
          const limits = TIER_LIMITS[tier] || TIER_LIMITS.pro;

          let trialDays = 7;
          let status: SubscriptionStatus = (profile.subscription_status as SubscriptionStatus) || 'trialing';
          if (profile.created_at) {
            const ageMs = Date.now() - new Date(profile.created_at).getTime();
            trialDays = Math.max(0, 7 - Math.floor(ageMs / (1000 * 60 * 60 * 24)));
            if (trialDays === 0 && status === 'trialing') {
              status = 'active';
            }
          }

          setSubState((prev) => ({
            ...prev,
            currentTier: tier,
            billingCycle: (profile.billing_cycle as BillingCycle) || prev.billingCycle,
            status,
            quotaUsed: profile.quota_used ?? prev.quotaUsed,
            quotaTotal: profile.quota_total ?? limits.maxAiRequestsPerMonth,
            daysRemainingInTrial: trialDays,
          }));
        }
      } catch (err) {
        console.warn('Subscription sync fallback active:', err);
      }
    }

    syncCloudSubscription();
    return () => {
      isMounted = false;
    };
  }, []);

  const openPricingModal = useCallback(() => setIsPricingModalOpen(true), []);
  const closePricingModal = useCallback(() => setIsPricingModalOpen(false), []);

  const upgradePlan = useCallback(async (targetTier: SubscriptionTier, cycle: BillingCycle) => {
    setLoading(true);
    try {
      const newLimits = TIER_LIMITS[targetTier];
      const renewalDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

      // Update local UI preview; privileged tier upgrades must be finalized via billing webhook
      setSubState((prev) => ({
        ...prev,
        currentTier: targetTier,
        billingCycle: cycle,
        quotaTotal: newLimits.maxAiRequestsPerMonth,
        renewsAt: renewalDate,
      }));

      toast.info(
        `Selected ${targetTier.toUpperCase()} (${cycle === 'annual' ? 'Annual' : 'Monthly'}). Billing portal required to finalize tier elevation.`
      );
      setIsPricingModalOpen(false);
    } finally {
      setLoading(false);
    }
  }, []);

  const consumeAiToken = useCallback(async (): Promise<boolean> => {
    if (!canExecuteAiPrompt(subState)) {
      toast.error(
        `Monthly AI review quota reached for ${subState.currentTier.toUpperCase()} tier. Upgrade for expanded capacity.`
      );
      setIsPricingModalOpen(true);
      return false;
    }

    if (subState.currentTier === 'ultra') {
      return true;
    }

    const nextUsed = subState.quotaUsed + 1;
    setSubState((prev) => ({
      ...prev,
      quotaUsed: nextUsed,
    }));

    supabase.auth.getSession().then(async ({ data: { session } }) => {
      const user = session?.user;
      if (user) {
        try {
          await supabase
            .from('profiles')
            .update({ quota_used: nextUsed })
            .eq('id', user.id);
        } catch {
          // Ignore background sync errors
        }
      }
    });

    return true;
  }, [subState]);

  return {
    subState,
    loading,
    isPricingModalOpen,
    openPricingModal,
    closePricingModal,
    upgradePlan,
    consumeAiToken,
  };
}
