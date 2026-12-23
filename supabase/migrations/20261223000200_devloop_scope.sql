-- 두 AI 우선 승인(관리자 지시 2026-12-23): auto_approve_scope = low(기본) | reviewed
-- reviewed: 통과 + 같은 커밋 CI + 차단 결함 0건 + 서버가 사람 확인 사유를 찾지 못한 변경. 통과 점수는 그대로(일반 90, 저위험 85)
create function private.devloop_auto_ok(p_evidence jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(private.devloop_low_risk(p_evidence)
    or (private.devloop_cfg() ->> 'auto_approve_scope' = 'reviewed' and p_evidence ->> 'tests' = 'ci_passed'
        and p_evidence -> 'blocking_count' = '0'::jsonb and p_evidence #> '{risk,human}' = 'null'::jsonb), false);
$$;
revoke all on function private.devloop_auto_ok(jsonb) from public, anon, authenticated, service_role;

create function pg_temp.patch(p_fn regprocedure, p_old text, p_new text) returns void language plpgsql as $$
declare
  d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_old, ''))) <> length(p_old) then
    raise exception 'patch target must appear exactly once in %: %', p_fn, p_old;
  end if;
  execute replace(d, p_old, p_new);
end;
$$;
do $do$
declare
  aft constant regprocedure := 'private.devloop_after_review(uuid)';
  val constant regprocedure := 'private.devloop_validate_settings()';
begin
  perform pg_temp.patch(aft, 'and private.devloop_low_risk(r.evidence)', 'and private.devloop_auto_ok(r.evidence)');
  perform pg_temp.patch(aft, $q$'자동 승인(사람 결정 아님): 저위험 변경 · 검수$q$, $q$'자동 승인(사람 결정 아님): 두 AI 승인 · 검수$q$);
  perform pg_temp.patch(aft, '저위험 변경을 자동 승인했습니다', '두 AI 승인으로 완료했습니다');
  perform pg_temp.patch(val, $q$'auto_merge_low_risk'];$q$, $q$'auto_merge_low_risk', 'auto_approve_scope'];$q$);
  perform pg_temp.patch(val, $q$  if coalesce((v ->> 'auto_merge_low_risk')::boolean, false) and not$q$,
    $q$  if coalesce(v -> 'auto_approve_scope', '"low"'::jsonb) not in ('"low"'::jsonb, '"reviewed"'::jsonb) then
    raise exception 'invalid value: auto_approve_scope low | reviewed' using errcode = '22023';
  end if;
  if coalesce((v ->> 'auto_merge_low_risk')::boolean, false) and not$q$);
end;
$do$;
drop function pg_temp.patch(regprocedure, text, text);
