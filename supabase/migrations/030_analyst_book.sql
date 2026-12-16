-- QuickServe — the credit analyst's view of the loan book (Operations Policy 2027)
--
-- Run once in the Supabase dashboard: SQL Editor → New query → paste this
-- whole file → Run. It is safe to run again. It does not change any data.
--
-- The loan book stays owner-only (020_staff_roles.sql). These two functions
-- give the credit analyst what they need to run the business day to day,
-- and nothing else:
--
--   * analyst_book()  — clients, loans and repayments, with collections notes
--     and payment arrangements. NOT the business's balances: no bank
--     accounts, capital, expenses, transfers, members, dividends or settings
--     (only the company's letterhead details, for letters).
--   * analyst_save()  — saves only what the analyst may change:
--       - a client's contact details (phone, address, employer, next of kin, notes)
--       - a loan's collections notes and payment arrangements
--       - a paid-up letter for a loan that has none (numbered by the database)
--       - NEW repayments (never edits or deletes one). Each is stamped with
--         who recorded it, and waits for the owner to check it against the
--         bank (reconciledAt stays empty until then).
--     Everything else the page sends is ignored. The save goes through the
--     ledger's normal history trigger, so the change log shows the analyst.

begin;

create or replace function public.analyst_book() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare d jsonb; r bigint;
begin
  if not public.is_staff() then raise exception 'Only staff can read the loan book.'; end if;
  select data, rev into d, r from public.ledger where id = 'main';
  if d is null then return jsonb_build_object('rev', 0, 'data', null); end if;
  return jsonb_build_object('rev', r, 'data', jsonb_build_object(
    'clients',  coalesce(d->'clients', '[]'::jsonb),
    'loans',    coalesce((select jsonb_agg(x - 'accountId') from jsonb_array_elements(coalesce(d->'loans', '[]'::jsonb)) x), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(x - 'accountId') from jsonb_array_elements(coalesce(d->'payments', '[]'::jsonb)) x), '[]'::jsonb),
    'settings', jsonb_strip_nulls(jsonb_build_object(
      'company', d->'settings'->'company', 'companyName', d->'settings'->'companyName', 'currency', d->'settings'->'currency')),
    'updatedAt', d->'updatedAt'));
end $$;

create or replace function public.analyst_save(p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cur jsonb; r bigint; who text; today date := (now() at time zone 'Africa/Windhoek')::date;
  out_clients jsonb; out_loans jsonb; out_payments jsonb; added jsonb := '[]'::jsonb; p jsonb; amt numeric; dt date; seq int; i int;
begin
  if not public.is_staff() then raise exception 'Only staff can save to the loan book.'; end if;
  select data, rev into cur, r from public.ledger where id = 'main' for update;
  if cur is null then raise exception 'There is no loan book yet.'; end if;
  if r <> p_rev then return jsonb_build_object('conflict', true); end if;
  select email into who from auth.users where id = auth.uid();

  -- Clients: only contact details change; no new or deleted clients.
  select coalesce(jsonb_agg(
    case when n.x is null then c.x
         else c.x || jsonb_strip_nulls(jsonb_build_object(
           'phone', left(n.x->>'phone', 40), 'address', left(n.x->>'address', 200), 'employer', left(n.x->>'employer', 120),
           'nextOfKin', left(n.x->>'nextOfKin', 160), 'notes', left(n.x->>'notes', 2000)))
    end order by c.i), '[]'::jsonb)
  into out_clients
  from jsonb_array_elements(coalesce(cur->'clients', '[]'::jsonb)) with ordinality c(x, i)
  left join lateral (select y as x from jsonb_array_elements(coalesce(p_data->'clients', '[]'::jsonb)) y where y->>'id' = c.x->>'id' limit 1) n on true;

  -- Loans: only collections notes and payment arrangements change.
  select coalesce(jsonb_agg(
    case when n.x is null then l.x
         else l.x || jsonb_build_object(
           'collections',  case when jsonb_typeof(n.x->'collections')  = 'array' and jsonb_array_length(n.x->'collections')  <= 500 then n.x->'collections'  else coalesce(l.x->'collections', '[]'::jsonb) end,
           'arrangements', case when jsonb_typeof(n.x->'arrangements') = 'array' and jsonb_array_length(n.x->'arrangements') <= 50  then n.x->'arrangements' else coalesce(l.x->'arrangements', '[]'::jsonb) end)
    end order by l.i), '[]'::jsonb)
  into out_loans
  from jsonb_array_elements(coalesce(cur->'loans', '[]'::jsonb)) with ordinality l(x, i)
  left join lateral (select y as x from jsonb_array_elements(coalesce(p_data->'loans', '[]'::jsonb)) y where y->>'id' = l.x->>'id' limit 1) n on true;

  -- Paid-up letters: the analyst may issue one for a loan that has none yet.
  -- The database gives it the next QS-PUL- number, the same series the owner uses.
  seq := coalesce((cur->'settings'->>'paidUpLetterSeq')::int, 0);
  for i in 0 .. coalesce(jsonb_array_length(out_loans), 0) - 1 loop
    if (out_loans->i->>'paidUpRef') is null and exists (
        select 1 from jsonb_array_elements(coalesce(p_data->'loans', '[]'::jsonb)) y
         where y->>'id' = out_loans->i->>'id' and coalesce(y->>'paidUpRef', '') <> '') then
      seq := seq + 1;
      out_loans := jsonb_set(out_loans, array[i::text], (out_loans->i) || jsonb_build_object(
        'paidUpRef', 'QS-PUL-' || to_char(today, 'YYYY') || '-' || lpad(seq::text, 4, '0'),
        'paidUpIssuedAt', to_char(today, 'YYYY-MM-DD')));
    end if;
  end loop;

  -- Repayments: existing ones are kept exactly as they are; new ones are checked and added.
  for p in select y from jsonb_array_elements(coalesce(p_data->'payments', '[]'::jsonb)) y loop
    continue when exists (select 1 from jsonb_array_elements(coalesce(cur->'payments', '[]'::jsonb)) e where e->>'id' = p->>'id');
    if coalesce(p->>'id', '') !~ '^[A-Za-z0-9_-]{4,60}$' then raise exception 'A repayment has no valid id.'; end if;
    if not exists (select 1 from jsonb_array_elements(coalesce(cur->'loans', '[]'::jsonb)) l where l->>'id' = p->>'loanId') then
      raise exception 'A repayment is for a loan that is not in the book.'; end if;
    begin amt := (p->>'amount')::numeric; dt := (p->>'date')::date; exception when others then raise exception 'Check the repayment amount and date.'; end;
    if amt is null or amt <= 0 or amt > 1000000 then raise exception 'The repayment amount must be more than zero.'; end if;
    if dt is null or dt > today or dt < today - 400 then raise exception 'The repayment date can''t be in the future or more than 400 days ago.'; end if;
    added := added || jsonb_build_array(jsonb_build_object(
      'id', p->>'id', 'loanId', p->>'loanId', 'amount', round(amt, 2), 'date', to_char(dt, 'YYYY-MM-DD'),
      'method', left(coalesce(p->>'method', ''), 40), 'reference', left(coalesce(p->>'reference', ''), 80), 'notes', left(coalesce(p->>'notes', ''), 500),
      'createdAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'recordedBy', coalesce(who, 'analyst'), 'reconciledAt', null));
  end loop;
  out_payments := coalesce(cur->'payments', '[]'::jsonb) || added;

  update public.ledger
     set data = cur || jsonb_build_object('clients', out_clients, 'loans', out_loans, 'payments', out_payments,
                                          'settings', coalesce(cur->'settings', '{}'::jsonb) || jsonb_build_object('paidUpLetterSeq', seq),
                                          'updatedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         rev = r + 1, updated_at = now(), updated_by = coalesce(who, 'analyst')
   where id = 'main';
  return public.analyst_book();
end $$;

revoke all on function public.analyst_book() from public;
revoke all on function public.analyst_save(jsonb, bigint) from public;
grant execute on function public.analyst_book() to authenticated;
grant execute on function public.analyst_save(jsonb, bigint) to authenticated;

commit;
