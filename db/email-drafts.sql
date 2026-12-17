-- ARN-285: Command Post's OWN workspace database ONLY. Draft migration, not an execution grant: the owner applies it.
-- Lets the approval gate save email drafts (ws_actions.kind 'email_draft'). Approving a draft never sends mail.
-- Only needed on a database made from db/workspace.sql before ARN-285; a fresh install already allows the kind.
-- Safe to run twice. Until it runs, an email proposal is refused with "proposals aren't set up yet" and nothing
-- is saved; Linear proposals keep working.
do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
    where con.conrelid = 'public.ws_actions'::regclass and con.contype = 'c'
      and pg_get_constraintdef(con.oid) like '%kind%'
  loop
    execute format('alter table public.ws_actions drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.ws_actions add constraint ws_actions_kind_check
  check (kind in ('linear_create_issue', 'linear_comment', 'email_draft'));
