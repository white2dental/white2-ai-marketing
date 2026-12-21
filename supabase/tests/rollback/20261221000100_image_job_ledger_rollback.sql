-- 롤백: 원장 객체만 삭제(데이터 있으면 55000 으로 중단·전부 보존). 오류는 DO 블록 하나에서만 발생
begin;
lock table private.image_generation_jobs in access exclusive mode;
do $$ begin
  if exists (select from private.image_generation_jobs) then raise exception 'image job data exists' using errcode = '55000'; end if;
  drop function public.svc_imgjob_register(uuid, text, uuid, uuid, text, text, text, text, integer, numeric), public.svc_imgjob_get(uuid, text);
  drop table private.image_generation_jobs;
  drop function private.imgjob_guard();
end $$;
commit;
