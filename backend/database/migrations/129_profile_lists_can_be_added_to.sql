-- 129_profile_lists_can_be_added_to.sql
--
-- My Profile > Fun Facts & Interests: let the three Add actions succeed.
--
-- 1. user_fun_facts.fact is a leftover of the table's first shape (see 069).
--    The API reads and writes `content`; nothing writes `fact`. It was still
--    NOT NULL, so every insert was refused. The column stays; it is no longer
--    required.
--
-- 2. Adding an interest or an expertise topic uses
--    ON CONFLICT (user_id, interest) / (user_id, topic), which needs a unique
--    index on those columns. Neither table had one, so every insert was
--    refused. Any duplicate rows (there should be none: inserts never worked)
--    are reduced to the oldest before the index is created.
--
-- Additive and re-runnable.

ALTER TABLE public.user_fun_facts
  ALTER COLUMN fact DROP NOT NULL;

DELETE FROM public.user_interests a
 USING public.user_interests b
 WHERE a.user_id = b.user_id
   AND a.interest = b.interest
   AND (a.created_at, a.id) > (b.created_at, b.id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_interests_user_interest
  ON public.user_interests (user_id, interest);

DELETE FROM public.user_expertise_topics a
 USING public.user_expertise_topics b
 WHERE a.user_id = b.user_id
   AND a.topic = b.topic
   AND (a.created_at, a.id) > (b.created_at, b.id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_expertise_topics_user_topic
  ON public.user_expertise_topics (user_id, topic);
