-- Content Studio 자산: 같은 콘텐츠·같은 파일 이름(확장자 제외)은 1건만 등록.
-- 공급사 작업 결과(<content_id>/<task_id>.<ext>)가 MIME 이 달라져도 중복 등록되지 않게 DB 에서 원자적으로 막는다(위반 = 23505 → 409).
create unique index content_assets_storage_stem_uq on public.content_assets ((split_part(storage_path, '.', 1)))
  where storage_path is not null;
