-- The service role cannot write auth.users directly. Keep EXECUTE limited to the
-- service role and use the function owner's privileges for this guarded delete.
alter function public.distrito_delete_unused_account(uuid, uuid) security definer;
