-- 29) reports ve blocks tablolarına istemciden DOĞRUDAN ekleme kapatılır (24 Ara 2026).
-- Uygulama bu tablolara hiç doğrudan yazmıyor; yazan yalnız sunucu (service_role, RLS'i geçer:
-- moderation.js). Politika açık kaldığı için tek hesap PostgREST ile sınırsız satır ekleyip
-- 500 MB'lık ücretsiz veritabanını doldurabilirdi; dolunca kimsenin ilerlemesi kaydedilmez.
drop policy if exists "own reports insert" on public.reports;
drop policy if exists "own blocks insert" on public.blocks;
