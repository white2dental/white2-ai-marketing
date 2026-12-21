-- 롤백: 원장 객체만 삭제(데이터 있으면 중단)
begin;
lock table private.image_generation_jobs in access exclusive mode;
do $$ begin if exists (select from private.image_generation_jobs) then raise exception 'image job data exists' using errcode = '55000'; end if; end $$;
drop function if exists public.svc_imgjob_register(uuid, text, uuid, uuid, text, text, text, text, integer, numeric),
  public.svc_imgjob_get(uuid, text);
drop table if exists private.image_generation_jobs;
drop function if exists private.imgjob_guard();
commit;
