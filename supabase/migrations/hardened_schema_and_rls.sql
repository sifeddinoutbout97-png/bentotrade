-- ============================================================================
-- BentoTrade V6 - Hardened Production Schema, RLS Policies & Triggers
-- Target: Supabase PostgreSQL 15+
-- Idempotent Migration Script
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================================
-- 1. PROFILES TABLE & STAFF HELPER
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  full_name TEXT,
  display_name TEXT,
  email TEXT,
  avatar_url TEXT,
  role TEXT CHECK (role IN ('user', 'trader', 'moderator', 'admin')) DEFAULT 'user',
  status TEXT CHECK (status IN ('active', 'suspended', 'disabled')) DEFAULT 'active',
  plan TEXT DEFAULT 'pro',
  is_admin BOOLEAN DEFAULT FALSE,
  subscription_tier TEXT CHECK (subscription_tier IN ('free', 'pro', 'ultra')) DEFAULT 'pro',
  subscription_status TEXT CHECK (subscription_status IN ('trialing', 'active', 'past_due', 'canceled')) DEFAULT 'trialing',
  quota_used INTEGER DEFAULT 0,
  quota_total INTEGER DEFAULT 250,
  billing_cycle TEXT CHECK (billing_cycle IN ('monthly', 'annual')) DEFAULT 'monthly',
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'plan') THEN
    ALTER TABLE public.profiles ADD COLUMN plan TEXT DEFAULT 'pro';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'is_admin') THEN
    ALTER TABLE public.profiles ADD COLUMN is_admin BOOLEAN DEFAULT FALSE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'subscription_tier') THEN
    ALTER TABLE public.profiles ADD COLUMN subscription_tier TEXT DEFAULT 'pro';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'subscription_status') THEN
    ALTER TABLE public.profiles ADD COLUMN subscription_status TEXT DEFAULT 'trialing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'quota_used') THEN
    ALTER TABLE public.profiles ADD COLUMN quota_used INTEGER DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'quota_total') THEN
    ALTER TABLE public.profiles ADD COLUMN quota_total INTEGER DEFAULT 250;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'billing_cycle') THEN
    ALTER TABLE public.profiles ADD COLUMN billing_cycle TEXT DEFAULT 'monthly';
  END IF;
END $$;

-- Secure helper function: checks role from DB only (never trusts client claims or hardcoded email)
CREATE OR REPLACE FUNCTION public.is_staff(user_uuid UUID DEFAULT auth.uid())
RETURNS BOOLEAN AS $$
DECLARE
  user_role TEXT;
  admin_flag BOOLEAN;
BEGIN
  IF user_uuid IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT role, is_admin INTO user_role, admin_flag
  FROM public.profiles
  WHERE id = user_uuid;

  RETURN COALESCE(admin_flag, FALSE) OR COALESCE(user_role, 'user') IN ('admin', 'moderator');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public;

CREATE OR REPLACE FUNCTION public.is_admin_user(user_uuid UUID DEFAULT auth.uid())
RETURNS BOOLEAN AS $$
DECLARE
  user_role TEXT;
  admin_flag BOOLEAN;
BEGIN
  IF user_uuid IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT role, is_admin INTO user_role, admin_flag
  FROM public.profiles
  WHERE id = user_uuid;

  RETURN COALESCE(admin_flag, FALSE) OR COALESCE(user_role, 'user') = 'admin';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public;

-- Sync new user signup into public.profiles
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (
    id,
    full_name,
    display_name,
    email,
    avatar_url,
    role,
    status,
    is_admin,
    created_at,
    updated_at
  )
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', split_part(NEW.email, '@', 1), 'Trader'),
    COALESCE(NEW.raw_user_meta_data->>'display_name', NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', split_part(NEW.email, '@', 1), 'Trader'),
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture', NULL),
    'user',
    'active',
    FALSE,
    NOW(),
    NOW()
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    full_name = COALESCE(public.profiles.full_name, EXCLUDED.full_name),
    display_name = COALESCE(public.profiles.display_name, EXCLUDED.display_name),
    avatar_url = COALESCE(public.profiles.avatar_url, EXCLUDED.avatar_url),
    updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE PROCEDURE public.handle_new_user();

-- Anti-privilege-escalation trigger on public.profiles
CREATE OR REPLACE FUNCTION public.protect_profile_sensitive_columns()
RETURNS TRIGGER AS $$
DECLARE
  jwt_role TEXT := COALESCE(current_setting('request.jwt.claim.role', TRUE), '');
BEGIN
  -- Allow postgres/service_role or verified admin users to alter privileged fields
  IF jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR public.is_admin_user(auth.uid()) THEN
    NEW.updated_at := NOW();
    RETURN NEW;
  END IF;

  -- Block non-admin authenticated users from self-elevating or forging plan quotas
  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.is_admin IS DISTINCT FROM OLD.is_admin
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW.subscription_tier IS DISTINCT FROM OLD.subscription_tier
     OR NEW.subscription_status IS DISTINCT FROM OLD.subscription_status
     OR NEW.quota_total IS DISTINCT FROM OLD.quota_total
  THEN
    RAISE EXCEPTION 'Forbidden: cannot modify privileged profile attributes directly';
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_protect_profile_sensitive_columns ON public.profiles;
CREATE TRIGGER trg_protect_profile_sensitive_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE PROCEDURE public.protect_profile_sensitive_columns();

-- ============================================================================
-- 2. TRADES & JOURNAL TABLES
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.trades (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  ticker TEXT NOT NULL,
  asset_class TEXT DEFAULT 'forex',
  market_type TEXT DEFAULT 'forex',
  direction TEXT CHECK (direction IN ('long', 'short')) NOT NULL,
  entry_price DOUBLE PRECISION NOT NULL,
  exit_price DOUBLE PRECISION,
  stop_loss DOUBLE PRECISION,
  position_size DOUBLE PRECISION NOT NULL DEFAULT 1,
  size_type TEXT DEFAULT 'Contracts',
  pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
  fees DOUBLE PRECISION DEFAULT 0,
  trade_date TEXT NOT NULL,
  outcome TEXT CHECK (outcome IN ('win', 'loss', 'breakeven', 'open')),
  status TEXT CHECK (status IN ('win', 'loss', 'breakeven', 'open')) NOT NULL DEFAULT 'win',
  risk_reward_ratio DOUBLE PRECISION,
  notes TEXT,
  tags TEXT[] DEFAULT '{}',
  external_id TEXT,
  image_urls TEXT[] DEFAULT '{}',
  ai_analysis TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'external_id') THEN
    ALTER TABLE public.trades ADD COLUMN external_id TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'asset_class') THEN
    ALTER TABLE public.trades ADD COLUMN asset_class TEXT DEFAULT 'forex';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'outcome') THEN
    ALTER TABLE public.trades ADD COLUMN outcome TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'size_type') THEN
    ALTER TABLE public.trades ADD COLUMN size_type TEXT DEFAULT 'Contracts';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'fees') THEN
    ALTER TABLE public.trades ADD COLUMN fees DOUBLE PRECISION DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'trades' AND column_name = 'tags') THEN
    ALTER TABLE public.trades ADD COLUMN tags TEXT[] DEFAULT '{}';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_trades_user_id_date ON public.trades(user_id, trade_date DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_user_external_id ON public.trades(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.journal_logs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  ticker TEXT NOT NULL,
  asset_class TEXT DEFAULT 'forex',
  market_type TEXT DEFAULT 'forex',
  direction TEXT,
  entry_price DOUBLE PRECISION,
  exit_price DOUBLE PRECISION,
  stop_loss DOUBLE PRECISION,
  position_size DOUBLE PRECISION,
  size_type TEXT,
  pnl DOUBLE PRECISION DEFAULT 0,
  fees DOUBLE PRECISION DEFAULT 0,
  trade_date TEXT,
  outcome TEXT,
  status TEXT,
  risk_reward_ratio DOUBLE PRECISION,
  notes TEXT,
  tags TEXT[] DEFAULT '{}',
  external_id TEXT,
  image_urls TEXT[] DEFAULT '{}',
  ai_analysis TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'journal_logs' AND column_name = 'external_id') THEN
    ALTER TABLE public.journal_logs ADD COLUMN external_id TEXT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_journal_logs_user_id ON public.journal_logs(user_id);

CREATE TABLE IF NOT EXISTS public.journal_entries (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  title TEXT,
  content TEXT,
  mood TEXT,
  entry_date TEXT,
  tags TEXT[] DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_journal_entries_user_id ON public.journal_entries(user_id);

-- ============================================================================
-- 3. BROKER CONNECTIONS & BROADCASTS
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.broker_connections (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  platform TEXT NOT NULL,
  server TEXT NOT NULL,
  account_login TEXT NOT NULL,
  starting_balance DOUBLE PRECISION DEFAULT 50000,
  current_balance DOUBLE PRECISION DEFAULT 50000,
  current_equity DOUBLE PRECISION DEFAULT 50000,
  currency TEXT DEFAULT 'USD',
  webhook_key TEXT,
  status TEXT DEFAULT 'connected',
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  UNIQUE (user_id, platform, account_login)
);

CREATE INDEX IF NOT EXISTS idx_broker_connections_user_id ON public.broker_connections(user_id);

CREATE TABLE IF NOT EXISTS public.broadcasts (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  message TEXT NOT NULL,
  level TEXT CHECK (level IN ('info', 'success', 'warning', 'emergency')) DEFAULT 'info',
  target_type TEXT CHECK (target_type IN ('all', 'ticker', 'sector')) DEFAULT 'all',
  target_value TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- ============================================================================
-- 4. SUPPORT TICKETS & MESSAGES (Fix broken is_staff = FALSE reference)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.support_tickets (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  subject TEXT NOT NULL,
  category TEXT CHECK (category IN ('billing', 'technical', 'general', 'feature')) DEFAULT 'general',
  priority TEXT CHECK (priority IN ('low', 'medium', 'high', 'urgent')) DEFAULT 'medium',
  status TEXT CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')) DEFAULT 'open',
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.ticket_messages (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  ticket_id UUID REFERENCES public.support_tickets(id) ON DELETE CASCADE NOT NULL,
  sender_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE OR REPLACE FUNCTION public.handle_ticket_message_inserted()
RETURNS TRIGGER AS $$
DECLARE
  sender_role TEXT;
BEGIN
  SELECT role INTO sender_role FROM public.profiles WHERE id = NEW.sender_id;

  UPDATE public.support_tickets
  SET 
    updated_at = NOW(),
    status = CASE 
      WHEN status IN ('resolved', 'closed') AND COALESCE(sender_role, 'user') NOT IN ('admin', 'moderator') THEN 'in_progress'
      ELSE status
    END
  WHERE id = NEW.ticket_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_ticket_message_inserted ON public.ticket_messages;
CREATE TRIGGER on_ticket_message_inserted
  AFTER INSERT ON public.ticket_messages
  FOR EACH ROW EXECUTE PROCEDURE public.handle_ticket_message_inserted();

-- ============================================================================
-- 5. ENABLE ROW LEVEL SECURITY ON ALL PUBLIC TABLES
-- ============================================================================
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.journal_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.broker_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.broadcasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_messages ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- 6. STRICT ANTI-IDOR OWNERSHIP POLICIES
-- ============================================================================

-- PROFILES
DROP POLICY IF EXISTS "Profiles are readable by authenticated users" ON public.profiles;
DROP POLICY IF EXISTS "Users can view own profile or staff all" ON public.profiles;
CREATE POLICY "Users can view own profile or staff all"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (id = auth.uid() OR public.is_staff(auth.uid()));

DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile or admin all" ON public.profiles;
CREATE POLICY "Users can update own profile or admin all"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (id = auth.uid() OR public.is_admin_user(auth.uid()))
  WITH CHECK (id = auth.uid() OR public.is_admin_user(auth.uid()));

-- TRADES
DROP POLICY IF EXISTS "Users manage own trades" ON public.trades;
DROP POLICY IF EXISTS "Users select own trades" ON public.trades;
DROP POLICY IF EXISTS "Users insert own trades" ON public.trades;
DROP POLICY IF EXISTS "Users update own trades" ON public.trades;
DROP POLICY IF EXISTS "Users delete own trades" ON public.trades;

CREATE POLICY "Users select own trades"
  ON public.trades FOR SELECT
  TO authenticated
  USING (user_id = auth.uid() OR public.is_admin_user(auth.uid()));

CREATE POLICY "Users insert own trades"
  ON public.trades FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Users update own trades"
  ON public.trades FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Users delete own trades"
  ON public.trades FOR DELETE
  TO authenticated
  USING (user_id = auth.uid() OR public.is_admin_user(auth.uid()));

-- JOURNAL LOGS
DROP POLICY IF EXISTS "Users manage own journal logs" ON public.journal_logs;
CREATE POLICY "Users manage own journal logs"
  ON public.journal_logs FOR ALL
  TO authenticated
  USING (user_id = auth.uid() OR public.is_admin_user(auth.uid()))
  WITH CHECK (user_id = auth.uid());

-- JOURNAL ENTRIES
DROP POLICY IF EXISTS "Users manage own journal entries" ON public.journal_entries;
CREATE POLICY "Users manage own journal entries"
  ON public.journal_entries FOR ALL
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- BROKER CONNECTIONS
DROP POLICY IF EXISTS "Users manage own broker connections" ON public.broker_connections;
CREATE POLICY "Users manage own broker connections"
  ON public.broker_connections FOR ALL
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- BROADCASTS (All authenticated users can read; only staff/admin can mutate)
DROP POLICY IF EXISTS "Authenticated users read broadcasts" ON public.broadcasts;
CREATE POLICY "Authenticated users read broadcasts"
  ON public.broadcasts FOR SELECT
  TO authenticated
  USING (TRUE);

DROP POLICY IF EXISTS "Staff manage broadcasts" ON public.broadcasts;
CREATE POLICY "Staff manage broadcasts"
  ON public.broadcasts FOR ALL
  TO authenticated
  USING (public.is_staff(auth.uid()))
  WITH CHECK (public.is_staff(auth.uid()));

-- SUPPORT TICKETS
DROP POLICY IF EXISTS "Users can view their own tickets" ON public.support_tickets;
CREATE POLICY "Users can view their own tickets"
  ON public.support_tickets FOR SELECT
  TO authenticated
  USING (user_id = auth.uid() OR public.is_staff(auth.uid()));

DROP POLICY IF EXISTS "Users can insert their own tickets" ON public.support_tickets;
CREATE POLICY "Users can insert their own tickets"
  ON public.support_tickets FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid() OR public.is_staff(auth.uid()));

DROP POLICY IF EXISTS "Staff can update any ticket" ON public.support_tickets;
CREATE POLICY "Staff can update any ticket"
  ON public.support_tickets FOR UPDATE
  TO authenticated
  USING (public.is_staff(auth.uid()) OR user_id = auth.uid())
  WITH CHECK (public.is_staff(auth.uid()) OR user_id = auth.uid());

-- TICKET MESSAGES (Fixed: removed non-existent is_staff column check)
DROP POLICY IF EXISTS "Users can view messages for their tickets" ON public.ticket_messages;
CREATE POLICY "Users can view messages for their tickets"
  ON public.ticket_messages FOR SELECT
  TO authenticated
  USING (
    public.is_staff(auth.uid()) OR
    EXISTS (
      SELECT 1 FROM public.support_tickets t
      WHERE t.id = ticket_messages.ticket_id
      AND t.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Users and staff can insert messages" ON public.ticket_messages;
CREATE POLICY "Users and staff can insert messages"
  ON public.ticket_messages FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_staff(auth.uid()) OR
    (
      sender_id = auth.uid() AND
      EXISTS (
        SELECT 1 FROM public.support_tickets t
        WHERE t.id = ticket_messages.ticket_id
        AND t.user_id = auth.uid()
      )
    )
  );

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
