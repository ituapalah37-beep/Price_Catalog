-- =====================================================================
-- Price Catalog PWA - Supabase setup
-- Paste this whole file into: Supabase Dashboard > SQL Editor > New query > Run.
-- Safe to re-run (idempotent).
--
-- SECURITY MODEL
--   * Row Level Security (RLS) is ENABLED on public.items and on
--     storage.objects (bucket "item-photos").
--   * Only authenticated users (auth.uid() IS NOT NULL) can select,
--     insert, update or delete. The anon role gets NO access.
--   * Single-tenant model: EVERY authenticated user can edit EVERY row. That is
--     intended for one shop/team. Keep sign-ups OFF (see below) or add an
--     allowlist (optional block at the bottom of this file).
--   * Create users manually: Dashboard > Authentication > Users > Add user.
--     Also disable public sign-ups: Authentication > Providers > Email >
--     turn OFF "Allow new users to sign up".
-- =====================================================================

-- ---------- 1. Table ----------
create table if not exists public.items (
  id          uuid primary key default gen_random_uuid(),
  name        text        not null check (char_length(btrim(name)) between 1 and 120),
  price       numeric(14,2) not null check (price >= 0),
  category    text        not null default '' check (char_length(category) <= 60),
  note        text        not null default '' check (char_length(note) <= 500),
  photo_path  text,
  created_by  uuid        default auth.uid() references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists items_name_idx     on public.items (lower(name));
create index if not exists items_category_idx on public.items (category);
create index if not exists items_created_idx  on public.items (created_at desc);

-- Photo paths must look like items/<uuid>.jpg (blocks path tricks such as ../).
-- NOT VALID = applies to new/changed rows without failing on legacy rows.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'items_photo_path_format') then
    alter table public.items
      add constraint items_photo_path_format
      check (photo_path is null or photo_path ~ '^items/[0-9a-fA-F-]{32,36}\.jpg$') not valid;
  end if;
end
$$;

-- keep updated_at fresh
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists items_set_updated_at on public.items;
create trigger items_set_updated_at
  before update on public.items
  for each row execute function public.set_updated_at();

-- ---------- 2. RLS on items ----------
alter table public.items enable row level security;

drop policy if exists "items_select_authenticated" on public.items;
drop policy if exists "items_insert_authenticated" on public.items;
drop policy if exists "items_update_authenticated" on public.items;
drop policy if exists "items_delete_authenticated" on public.items;

create policy "items_select_authenticated" on public.items
  for select to authenticated
  using (auth.uid() is not null);

create policy "items_insert_authenticated" on public.items
  for insert to authenticated
  with check (auth.uid() is not null and created_by = auth.uid());

create policy "items_update_authenticated" on public.items
  for update to authenticated
  using (auth.uid() is not null)
  with check (auth.uid() is not null);

create policy "items_delete_authenticated" on public.items
  for delete to authenticated
  using (auth.uid() is not null);

-- Make sure anon has nothing, authenticated has table privileges (RLS filters rows).
revoke all on public.items from public, anon;
grant select, insert, update, delete on public.items to authenticated;

-- ---------- 3. Realtime ----------
-- Needed for multi-device live sync.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'items'
  ) then
    alter publication supabase_realtime add table public.items;
  end if;
end
$$;

-- ---------- 4. Storage bucket (private) ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'item-photos',
  'item-photos',
  false,                                   -- private: photos are read via signed URLs
  2097152,                                 -- 2 MB hard cap (client compresses far below this)
  array['image/jpeg', 'image/webp', 'image/png']
)
on conflict (id) do update
  set public             = excluded.public,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ---------- 5. RLS on storage.objects for the bucket ----------
-- (RLS is already enabled on storage.objects by Supabase.)
drop policy if exists "item_photos_select_authenticated" on storage.objects;
drop policy if exists "item_photos_insert_authenticated" on storage.objects;
drop policy if exists "item_photos_update_authenticated" on storage.objects;
drop policy if exists "item_photos_delete_authenticated" on storage.objects;

create policy "item_photos_select_authenticated" on storage.objects
  for select to authenticated
  using (bucket_id = 'item-photos' and auth.uid() is not null);

create policy "item_photos_insert_authenticated" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'item-photos' and auth.uid() is not null
    and (storage.foldername(name))[1] = 'items'
  );

create policy "item_photos_update_authenticated" on storage.objects
  for update to authenticated
  using (bucket_id = 'item-photos' and auth.uid() is not null)
  with check (
    bucket_id = 'item-photos' and auth.uid() is not null
    and (storage.foldername(name))[1] = 'items'
  );

create policy "item_photos_delete_authenticated" on storage.objects
  for delete to authenticated
  using (bucket_id = 'item-photos' and auth.uid() is not null);


-- ---------- 6. OPTIONAL: restrict to specific users (allowlist) ----------
-- Use this if sign-ups could ever be re-enabled. Replace the UUIDs with the
-- ids from Authentication > Users, then uncomment and run. Policies are
-- permissive (OR-ed), so first DROP the four *_authenticated policies above
-- for the same command, or the allowlist adds nothing.
--
-- create table if not exists public.allowed_users (user_id uuid primary key references auth.users(id) on delete cascade);
-- alter table public.allowed_users enable row level security;   -- no policies = no client access
-- insert into public.allowed_users values ('00000000-0000-0000-0000-000000000000') on conflict do nothing;
-- create policy "items_allowlist_all" on public.items for all to authenticated
--   using (exists (select 1 from public.allowed_users a where a.user_id = auth.uid()))
--   with check (exists (select 1 from public.allowed_users a where a.user_id = auth.uid()) and created_by = auth.uid());
