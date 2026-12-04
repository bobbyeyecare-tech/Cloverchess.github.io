-- CloverChess backend. Paste ALL of this into Supabase > SQL Editor and press Run.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.cc_users(
  name text primary key,
  pass text not null,
  rating int not null default 100,
  data jsonb not null default '{}',      -- bio, picture, icons (public)
  settings jsonb not null default '{}',  -- theme etc. (private)
  dev boolean not null default false,
  banned boolean not null default false,
  lb_ban boolean not null default false,
  temp_ban_until bigint not null default 0,
  fails int not null default 0,
  locked_until timestamptz,
  created bigint not null default (extract(epoch from now())*1000)::bigint
);
-- "Clover" and "clover" count as the same name
create unique index if not exists cc_users_lower on public.cc_users(lower(name));
create table if not exists public.cc_sessions(
  token text primary key,
  name text not null references public.cc_users(name) on delete cascade
);
create table if not exists public.cc_friends(
  owner text references public.cc_users(name) on delete cascade,
  friend text references public.cc_users(name) on delete cascade,
  primary key(owner,friend)
);
create table if not exists public.cc_duels(
  id bigserial primary key,
  sender text not null references public.cc_users(name) on delete cascade,
  target text not null references public.cc_users(name) on delete cascade,
  mode text not null, time_label text not null
);

-- Nobody can read or edit the tables directly. Everything goes through the functions below.
alter table public.cc_users enable row level security;
alter table public.cc_sessions enable row level security;
alter table public.cc_friends enable row level security;
alter table public.cc_duels enable row level security;
revoke all on public.cc_users, public.cc_sessions, public.cc_friends, public.cc_duels from anon, authenticated;

-- keep only safe profile fields
create or replace function public.cc_clean(d jsonb) returns jsonb language plpgsql immutable as $$
declare r jsonb := '{}';
begin
  if d ? 'bio' then r := r || jsonb_build_object('bio', left(d->>'bio',120)); end if;
  if length(d->>'pfp') < 60000 and d->>'pfp' ~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$' then r := r || jsonb_build_object('pfp', d->>'pfp'); end if;
  if length(d->>'icon') <= 4 and d->>'icon' !~ '[<>&"'']' then r := r || jsonb_build_object('icon', d->>'icon'); end if;
  if jsonb_typeof(d->'icons') = 'array' then
    r := r || jsonb_build_object('icons', coalesce((select jsonb_agg(v) from
      (select v from jsonb_array_elements_text(d->'icons') v where length(v) <= 8 limit 3) s), '[]'::jsonb));
  end if;
  return r;
end $$;

create or replace function public.cc_me(p_token text) returns text
language sql security definer set search_path = public as $$
  select name from cc_sessions where token = p_token
$$;

create or replace function public.cc_new_session(p_name text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare t text := encode(gen_random_bytes(32),'hex');
begin
  insert into cc_sessions values (t, p_name);
  return jsonb_build_object('token', t, 'name', p_name);
end $$;

create or replace function public.cc_register(p_name text, p_pass text, p_old jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_name is null or p_name !~ '^[a-zA-Z0-9_]{3,16}$' then return '{"error":"Use 3–16 letters, numbers, or underscores."}'; end if;
  if p_pass is null or length(p_pass) < 4 then return '{"error":"Password must be at least 4 characters."}'; end if;
  begin
    insert into cc_users(name, pass, rating, data, dev) values (
      p_name, crypt(p_pass, gen_salt('bf')),
      case when p_old->>'rating' ~ '^[0-9]{1,4}$' then greatest(100, least(3500, (p_old->>'rating')::int)) else 100 end,
      cc_clean(coalesce(p_old,'{}')),
      lower(p_name) = 'clover');
  exception when unique_violation then
    return '{"error":"That username is already taken."}';
  end;
  return cc_new_session(p_name);
end $$;

create or replace function public.cc_login(p_name text, p_pass text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare u cc_users;
begin
  select * into u from cc_users where lower(name) = lower(p_name);
  if not found then return '{"error":"Username or password is incorrect."}'; end if;
  if u.locked_until > now() then return '{"error":"Too many tries. Wait one minute."}'; end if;
  if u.pass <> crypt(p_pass, u.pass) then
    update cc_users set fails = case when fails >= 9 then 0 else fails + 1 end,
      locked_until = case when fails >= 9 then now() + interval '1 minute' end where name = u.name;
    return '{"error":"Username or password is incorrect."}';
  end if;
  update cc_users set fails = 0, locked_until = null where name = u.name;
  return cc_new_session(u.name);
end $$;

create or replace function public.cc_logout(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin delete from cc_sessions where token = p_token; return '{}'; end $$;

create or replace function public.cc_state(p_token text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := cc_me(p_token);
begin
  return jsonb_build_object(
    'me', me,
    'users', coalesce((select jsonb_object_agg(name, data || jsonb_build_object('rating',rating,'created',created,
      'dev',dev,'banned',banned,'lbBan',lb_ban,'tempBanUntil',temp_ban_until)) from cc_users), '{}'::jsonb),
    'friends', coalesce((select jsonb_agg(friend) from cc_friends where owner = me), '[]'::jsonb),
    'duels', coalesce((select jsonb_agg(jsonb_build_object('id',id,'from',sender,'to',target,'mode',mode,'time',time_label) order by id)
      from cc_duels where target = me), '[]'::jsonb),
    'settings', (select settings from cc_users where name = me));
end $$;

create or replace function public.cc_save(p_token text, p_profile jsonb default null, p_settings jsonb default null, p_rating int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := cc_me(p_token);
begin
  if me is null then return '{"error":"Please sign in again."}'; end if;
  if p_profile is not null then update cc_users set data = cc_clean(p_profile) where name = me; end if;
  if p_settings is not null and length(p_settings::text) < 1000 then update cc_users set settings = p_settings where name = me; end if;
  -- one game can only move a rating by 32 points
  if p_rating is not null then update cc_users set rating = greatest(100, least(3500, greatest(rating-32, least(rating+32, p_rating)))) where name = me; end if;
  return '{}';
end $$;

create or replace function public.cc_friend(p_token text, p_name text, p_add boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := cc_me(p_token);
begin
  if me is null then return '{"error":"Please sign in again."}'; end if;
  if p_add then
    insert into cc_friends select me, name from cc_users where name = p_name and name <> me on conflict do nothing;
  else delete from cc_friends where owner = me and friend = p_name; end if;
  return '{}';
end $$;

create or replace function public.cc_duel(p_token text, p_to text, p_mode text, p_time text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := cc_me(p_token);
begin
  if me is null then return '{"error":"Please sign in again."}'; end if;
  if exists(select 1 from cc_users where name = me and (banned or temp_ban_until > extract(epoch from now())*1000)) then
    return '{"error":"Your account is banned from playing online"}'; end if;
  delete from cc_duels where sender = me and target = p_to;
  insert into cc_duels(sender,target,mode,time_label) select me, name, left(p_mode,10), left(p_time,10) from cc_users where name = p_to and name <> me;
  return '{}';
end $$;

create or replace function public.cc_duel_done(p_token text, p_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
begin delete from cc_duels where id = p_id and target = cc_me(p_token); return '{}'; end $$;

create or replace function public.cc_admin(p_token text, p_act text, p_name text, p_value int default 0) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := cc_me(p_token); now_ms bigint := (extract(epoch from now())*1000)::bigint;
begin
  if not exists(select 1 from cc_users where name = me and dev) then return '{"error":"Admins only."}'; end if;
  if p_act = 'elo' then update cc_users set rating = greatest(100, least(3500, p_value)) where name = p_name;
  elsif p_act = 'ban' then update cc_users set banned = not banned where name = p_name and not dev;
  elsif p_act = 'lb' then update cc_users set lb_ban = not lb_ban where name = p_name and not dev;
  elsif p_act = 'temp' then update cc_users set temp_ban_until = case when temp_ban_until > now_ms then 0
      else now_ms + greatest(1, least(168, p_value)) * 3600000::bigint end where name = p_name and not dev;
  elsif p_act = 'delete' then delete from cc_users where name = p_name and not dev;
  end if;
  return '{}';
end $$;

-- internal helpers are not callable from the website
revoke execute on function public.cc_me(text), public.cc_new_session(text) from public, anon, authenticated;
grant execute on function public.cc_register(text,text,jsonb), public.cc_login(text,text), public.cc_logout(text),
  public.cc_state(text), public.cc_save(text,jsonb,jsonb,int), public.cc_friend(text,text,boolean),
  public.cc_duel(text,text,text,text), public.cc_duel_done(text,bigint), public.cc_admin(text,text,text,int) to anon, authenticated;
