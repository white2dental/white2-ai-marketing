-- 시험 의뢰 생성 경로와 표식. 기존 함수·RLS 무변경.
-- 표식 = 연결 작업 is_test(생성 때만 부여). 제목 접두어는 표식 아님.
-- studio_is_test: DEFINER, viewer 이상 = 의뢰 읽기 범위(studio_briefs_select: is_admin()).
create function private.studio_create_test(p_brief jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_title text; r jsonb;
begin
  perform private.collab_require('editor');
  if p_brief is null or jsonb_typeof(p_brief) is distinct from 'object' then
    raise exception 'brief object required' using errcode = '22023';
  end if;
  -- 접두어 전 제목 검증. trim()은 탭·개행을 남기므로 접두어 제거 전후 모두 [[:space:]] 로 제거
  v_title := regexp_replace(coalesce(p_brief ->> 'title', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_title := regexp_replace(regexp_replace(v_title, '^\[시험\]', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
  if char_length(v_title) not between 2 and 120 then
    raise exception 'title 2..120 chars required' using errcode = '22023';
  end if;
  v_title := '[시험] ' || v_title;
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
