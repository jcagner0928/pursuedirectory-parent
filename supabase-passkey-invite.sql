with target_account as (
  select user_id
  from public.directory_accounts
  where email = lower('<ACCOUNT_EMAIL>')
    and is_active = true
),
new_token as (
  select encode(extensions.gen_random_bytes(32), 'hex') as token
),
new_invitation as (
  insert into public.directory_invitations (user_id, token_hash, expires_at)
  select target_account.user_id,
         encode(extensions.digest(new_token.token, 'sha256'), 'hex'),
         now() + interval '7 days'
  from target_account
  cross join new_token
  returning id
)
select 'https://pursuedirectory-leaders-991f.onrender.com/#invite=' || new_token.token
  as invitation_link
from new_token
cross join new_invitation;
