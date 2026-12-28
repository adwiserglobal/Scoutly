alter table public.referral_commissions add column if not exists paid_by text, add column if not exists payout_reference text;
notify pgrst, 'reload schema';
