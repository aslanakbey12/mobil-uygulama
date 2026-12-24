-- 31) Kurulum kaynağı sayacı (kimliksiz): hangi bağlantı kaç kişi getirdi, kaçı döndü?
-- Satır = (bağlantı etiketi, kuruluma göre gün, platform) için kaç açılış. Kurulum günü BİLEREK yok:
-- az kurulumlu bir günde etiket + tarih tek kişiyi işaret edebilirdi.
-- Hepsi idempotenttir, tekrar çalıştırmak güvenli.
create table if not exists public.anonim_kaynak (
  kaynak    text not null check (kaynak ~ '^[a-z0-9_-]{1,40}$'),
  gun_farki int  not null check (gun_farki between 0 and 400),
  platform  text not null check (platform in ('android', 'ios', 'web')),
  adet      int  not null default 0,
  primary key (kaynak, gun_farki, platform)
);
-- RLS açık, politika yok: yalnız sunucunun service-role anahtarı yazar.
alter table public.anonim_kaynak enable row level security;
revoke all on public.anonim_kaynak from anon, authenticated;

create or replace function public.anonim_kaynak_artir(p_kaynak text, p_gun_farki int, p_platform text)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.anonim_kaynak as t (kaynak, gun_farki, platform, adet)
  values (p_kaynak, p_gun_farki, p_platform, 1)
  on conflict (kaynak, gun_farki, platform)
  do update set adet = t.adet + 1;
$$;
revoke all on function public.anonim_kaynak_artir(text, int, text) from public, anon, authenticated;
grant execute on function public.anonim_kaynak_artir(text, int, text) to service_role;
