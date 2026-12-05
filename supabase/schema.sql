-- ============================================================================
-- NEW GAZIABAD RESULTS — Supabase (PostgreSQL) Database Schema
-- Paste this entire script into Supabase Dashboard -> SQL Editor -> Run
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.markets (
  id TEXT PRIMARY KEY,
  market_name TEXT NOT NULL UNIQUE,
  today_number TEXT NOT NULL DEFAULT 'XX',
  yesterday_number TEXT NOT NULL DEFAULT '--',
  draw_time TEXT NOT NULL DEFAULT '12:00 PM',
  status TEXT NOT NULL DEFAULT 'Active',
  highlighted_yellow BOOLEAN NOT NULL DEFAULT FALSE,
  last_shifted_date TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.daily_results (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL DEFAULT '',
  market_name TEXT NOT NULL,
  result_date TEXT NOT NULL,
  result TEXT NOT NULL,
  result_number TEXT NOT NULL,
  draw_time TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT daily_results_market_date_unique UNIQUE (market_name, result_date)
);

CREATE INDEX IF NOT EXISTS idx_daily_results_date
  ON public.daily_results (result_date DESC);

CREATE INDEX IF NOT EXISTS idx_daily_results_market_date
  ON public.daily_results (market_name, result_date);

-- Lock down direct browser access via RLS; backend uses SUPABASE_SERVICE_ROLE_KEY server-side.
ALTER TABLE public.markets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_results ENABLE ROW LEVEL SECURITY;

-- Seed initial default markets (safe to re-run)
INSERT INTO public.markets (id, market_name, today_number, yesterday_number, draw_time, status, highlighted_yellow, last_shifted_date)
VALUES
  ('m-1', 'Disawer', 'XX', '--', '05:15 AM', 'Active', FALSE, ''),
  ('m-2', 'Dehli Noon', 'XX', '--', '03:15 PM', 'Active', FALSE, ''),
  ('m-3', 'Punjab Day', 'XX', '--', '05:15 PM', 'Active', FALSE, ''),
  ('m-4', 'Faridabad', 'XX', '--', '06:15 PM', 'Active', TRUE, ''),
  ('m-5', 'New faridabad', 'XX', '--', '07:15 PM', 'Active', FALSE, ''),
  ('m-6', 'Gaziabad', 'XX', '--', '09:30 PM', 'Active', TRUE, ''),
  ('m-7', 'New gaziabad', 'XX', '--', '09:45 PM', 'Active', FALSE, ''),
  ('m-8', 'Gali', 'XX', '--', '11:30 PM', 'Active', TRUE, '')
ON CONFLICT (id) DO NOTHING;
