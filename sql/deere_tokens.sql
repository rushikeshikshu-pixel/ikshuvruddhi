-- sql/deere_tokens.sql
-- Encrypted John Deere OAuth tokens for the hosted CaneOS backend (Render).
-- Rows hold Fernet ciphertext only (encrypted with DEERE_TOKEN_ENC_KEY on the server); never plaintext tokens.
-- One row per (environment, org_key); sandbox and production are separate rows.

create table if not exists public.deere_tokens (
    environment text        not null check (environment in ('sandbox', 'production')),
    org_key     text        not null,
    ciphertext  text        not null,
    updated_at  timestamptz not null default now(),
    primary key (environment, org_key)
);

-- Service-role only: RLS enabled, no policies for anon/authenticated, and their privileges revoked.
-- The service role bypasses RLS.
alter table public.deere_tokens enable row level security;
revoke all on table public.deere_tokens from anon, authenticated, public;
grant select, insert, update, delete on table public.deere_tokens to service_role;
