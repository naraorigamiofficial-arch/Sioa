revoke execute on function public.is_sioa_staff() from anon;
revoke all on table public.vagh2027_registrations from anon;
revoke insert, update, delete, truncate on table public.vagh2027_registrations from authenticated;
revoke insert, update, delete, truncate on table public.vagh2027_pricing from anon, authenticated;
revoke insert, update, delete, truncate on table public.vagh2027_config from anon, authenticated;
revoke all on table public.sioa_staff from anon, authenticated;
drop policy "Users read own vagh2027 registration" on public.vagh2027_registrations;
drop policy "Staff read all vagh2027 registrations" on public.vagh2027_registrations;
create policy "Users read own vagh2027 registration" on public.vagh2027_registrations
  for select to authenticated using (auth.uid() = user_id);
create policy "Staff read all vagh2027 registrations" on public.vagh2027_registrations
  for select to authenticated using (public.is_sioa_staff());
