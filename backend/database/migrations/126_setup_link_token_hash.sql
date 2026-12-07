-- 126_setup_link_token_hash.sql
--
-- A password setup link is now kept as the SHA-256 of its token, in a new
-- column, and looked up by that hash. The token itself is only ever in the
-- link that was sent (backend/src/services/password-setup.service.ts).
--
-- Links sent before this upgrade keep working: each existing row gets the hash
-- of the token it holds, computed the same way the service computes it
-- (SHA-256 of the UTF-8 text, lower-case hex), and the token is then cleared.
--
-- Why a new column and not the hash written over the token: a token and a hash
-- are both 64 hex characters, so a row that was already converted could not be
-- told from one that was not, and a second run would hash the hashes and break
-- every outstanding link. Here the token column says which rows are still to
-- do (it is NULL once converted), so the file is safe to run again: the second
-- run finds nothing to change. The migration runner also records the file in
-- schema_migrations and applies it once.
--
-- Additive: one new nullable column and one relaxed NOT NULL. Nothing is
-- renamed or dropped. The old unique constraint on token stays; it allows any
-- number of NULLs. See docs/UPGRADING.md.

ALTER TABLE public.password_setup_tokens
  ADD COLUMN IF NOT EXISTS token_hash character varying(64);

COMMENT ON COLUMN public.password_setup_tokens.token_hash IS
  'SHA-256 (lower-case hex) of the setup token. The token itself is not stored.';
COMMENT ON COLUMN public.password_setup_tokens.token IS
  'No longer written. NULL on every row since migration 126; see token_hash.';

ALTER TABLE public.password_setup_tokens
  ALTER COLUMN token DROP NOT NULL;

UPDATE public.password_setup_tokens
   SET token_hash = encode(sha256(convert_to(token, 'UTF8')), 'hex'),
       token = NULL
 WHERE token IS NOT NULL;

-- One row per link, and the index the lookup uses.
CREATE UNIQUE INDEX IF NOT EXISTS password_setup_tokens_token_hash_key
  ON public.password_setup_tokens (token_hash);
