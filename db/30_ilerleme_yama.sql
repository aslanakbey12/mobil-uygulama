-- 30) İlerlemenin yalnız DEĞİŞEN parçasını yaz (24 Ara 2026). İstemci: app/src/core/bulutyama.js.
-- Saklanan biçim aynı (progress.data); eski uygulama sürümleri etkilenmez. Bu dosya
-- çalıştırılmadan da uygulama çalışır: fonksiyon yoksa istemci tam yazmaya döner.
-- SECURITY INVOKER: satır güvenliği (own progress) aynen geçerli.
-- p_damga: istemcinin gördüğü son updated_at. Satır o arada başka cihazdan değiştiyse
-- hiçbir şey yazılmaz ve false döner; istemci önce okuyup birleştirir.
create or replace function public.progress_yama(
  p_damga timestamptz, p_yeni timestamptz, p_ust jsonb, p_kart jsonb, p_sil text[]
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
begin
  update public.progress
     set data = data || coalesce(p_ust, '{}'::jsonb) || jsonb_build_object('cards',
           (coalesce(data->'cards', '{}'::jsonb) - coalesce(p_sil, '{}'::text[])) || coalesce(p_kart, '{}'::jsonb)),
         updated_at = p_yeni
   where user_id = (select auth.uid()) and updated_at = p_damga;
  return found;
end $$;
revoke execute on function public.progress_yama(timestamptz, timestamptz, jsonb, jsonb, text[]) from public, anon;
grant  execute on function public.progress_yama(timestamptz, timestamptz, jsonb, jsonb, text[]) to authenticated;
