-- 시험 의뢰(비환자 합성 자료 전용) 공식 생성 경로와 신뢰 표식. 기존 함수·RLS·데이터 무변경, 함수 3개 추가만.
-- 표식 = 의뢰에 연결된 공동 작업실 작업(content_studio)의 is_test. 생성 시점에만 부여(사후 표시 함수 없음), 제목 접두어는 표식이 아님.
-- 사용처: Content Studio "내부 적재 시험" 버튼 표시(화면)와 /api/studio-asset-ingest 허용(서버, 사용자 토큰으로 재확인).
create function private.studio_create_test(p_brief jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_title text := trim(coalesce(p_brief ->> 'title', '')); r jsonb;
begin
  perform private.collab_require('editor');
  if jsonb_typeof(p_brief) <> 'object' then raise exception 'brief object required' using errcode = '22023'; end if;
  if v_title not like '[시험]%' then v_title := '[시험] ' || v_title; end if;
  r := private.studio_create(jsonb_set(p_brief, '{title}', to_jsonb(v_title)));
  update public.work_tasks set is_test = true where id = (r ->> 'task_id')::uuid and content_id = (r ->> 'content_id')::uuid;
  if not found then raise exception 'test task link missing' using errcode = 'P0002'; end if;
  perform private.collab_audit('studio.create_test', 'contents', r ->> 'content_id', jsonb_build_object('task_id', r ->> 'task_id'));
  return r || jsonb_build_object('is_test', true);
end $$;

create function private.studio_is_test(p_content_id uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.collab_require('viewer');
  return exists (select 1 from public.studio_briefs b join public.work_tasks t on t.id = b.task_id
                  where b.content_id = p_content_id and t.content_id = p_content_id
                    and t.task_type = 'content_studio' and t.is_test);
end $$;

create function public.studio_create_test(p_brief jsonb) returns jsonb
language sql security invoker set search_path = '' as $$ select private.studio_create_test(p_brief); $$;
create function public.studio_is_test(p_content_id uuid) returns boolean
language sql stable security invoker set search_path = '' as $$ select private.studio_is_test(p_content_id); $$;

revoke all on function private.studio_create_test(jsonb), private.studio_is_test(uuid),
  public.studio_create_test(jsonb), public.studio_is_test(uuid) from public, anon, authenticated;
grant execute on function private.studio_create_test(jsonb), private.studio_is_test(uuid),
  public.studio_create_test(jsonb), public.studio_is_test(uuid) to authenticated;
