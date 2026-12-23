import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { CHANNEL_LABELS, DELIVERABLE_LABELS, STAGE_LABELS, fmtFormat } from '../../lib/studio/formats';
import type { DataError } from '../../services/errors';
import { listStudio } from '../../services/studioService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { BriefForm } from './BriefForm';
import { CampaignPanel } from './CampaignPanel';
import { CopyDraftPanel } from './CopyDraftPanel';
import { COPY_STAGES, stageTone } from './studioLogic';

export function StudioListPage() {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK.editor);
  const [showForm, setShowForm] = useState(false);
  // 열린 의뢰는 주소(?draft=)에 둔다 — 새로고침·즐겨찾기로 같은 의뢰를 다시 열 수 있다
  const [params, setParams] = useSearchParams();
  const draftId = params.get('draft');
  const [justCreated, setJustCreated] = useState<string | null>(null);
  const [late, setLate] = useState<{ title: string; error: DataError | null } | null>(null);
  const dirty = useRef(false);
  const setDirty = useCallback((v: boolean) => { dirty.current = v; }, []);
  const load = useCallback(() => listStudio(), []);
  const list = useAsyncData(load);

  /** 저장하지 않은 의뢰·카피 입력이 있으면 확인 후에만 화면을 바꾼다 */
  const canLeave = () => !dirty.current || confirm('저장하지 않은 입력이 있습니다. 버리고 이동할까요?');
  const guard = (e: MouseEvent) => { if (!canLeave()) e.preventDefault(); };
  const open = (id: string | null, form = false) => {
    dirty.current = false;
    setShowForm(form);
    setParams(id ? { draft: id } : {});
  };
  const created = (id: string) => {
    setJustCreated(id);
    open(id);
    list.reload();
  };
  /** 등록 응답 전에 폼을 떠난 경우: 지금 열린 화면과 입력은 그대로 두고 결과만 알린다 */
  const lateResult = (title: string, error: DataError | null) => {
    setLate({ title, error });
    list.reload();
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>이미지·카드뉴스 제작 (Content Studio)</h1>
          <p className="muted">의뢰 → 기획안 → 카피·시각 콘셉트 → 제작 → 검수 → 수정 → 승인. 한글 문구는 편집 가능한 텍스트로 합성하며, 승인된 버전만 잠금·납품됩니다.</p>
        </div>
        <div className="row-gap">
          <button className="btn" onClick={list.reload} disabled={list.loading}>새로고침</button>
          {canEdit && <button className="btn btn-primary" onClick={() => { if (canLeave()) open(null, !showForm); }}>{showForm ? '의뢰 닫기' : '새 제작 의뢰'}</button>}
        </div>
      </div>

      <CampaignPanel onLeave={guard} />

      <div className="alert alert-info">
        AI 이미지 생성은 <b>미연동</b>입니다(이미지 비용 가드 구현 전 실제 호출 차단). 배경은 직접 올린 사진 또는 <b>모의 배경</b>(승인 불가)만 사용할 수 있습니다.
      </div>

      {list.error && (
        <div className={`alert ${list.error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          {list.error.kind === 'schema_missing' ? 'Content Studio 마이그레이션(20261211000100_content_studio.sql)이 적용되지 않았습니다. docs/CONTENT_STUDIO.md 를 참고하십시오.' : list.error.message}
        </div>
      )}

      {late && (
        <div className={`alert ${late.error ? 'alert-error' : 'alert-success'}`} role={late.error ? 'alert' : 'status'}>
          {late.error ? `앞서 보낸 ‘${late.title}’ 의뢰를 등록하지 못했습니다. ${late.error.message}` : `앞서 보낸 ‘${late.title}’ 의뢰가 등록되었습니다. 아래 목록에서 열 수 있습니다.`}{' '}
          <button type="button" className="btn btn-sm" onClick={() => setLate(null)}>알림 지우기</button>
        </div>
      )}

      {showForm && canEdit && <div onChange={() => setDirty(true)}><BriefForm onCreated={created} onLateResult={lateResult} onDirty={() => setDirty(true)} /></div>}
      {draftId && !showForm && (
        <CopyDraftPanel key={draftId} contentId={draftId} canEdit={canEdit} justCreated={justCreated === draftId}
          onDirty={setDirty} onSaved={list.reload} onLeave={guard} onClose={() => { if (canLeave()) open(null); }} />
      )}

      <Panel title="제작 목록" subtitle="최근 수정 순">
        {list.loading && !list.data && <div className="loading">불러오는 중…</div>}
        {list.data && list.data.length === 0 && (
          <EmptyState title="아직 제작 의뢰가 없습니다">{canEdit ? '위의 새 제작 의뢰로 시작하십시오.' : '편집자 이상이 의뢰를 등록할 수 있습니다.'}</EmptyState>
        )}
        {list.data && list.data.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr><th>제목</th><th>유형</th><th>채널·규격</th><th>단계</th><th>현재 버전</th><th>수정</th><th>카피</th></tr>
              </thead>
              <tbody>
                {list.data.map((r) => (
                  <tr key={r.id}>
                    <td><Link to={`/content-studio/${r.id}`} onClick={guard}>{r.title}</Link><div className="muted small">{r.brand}{r.branch ? ` · ${r.branch}` : ''}</div></td>
                    <td>{DELIVERABLE_LABELS[r.deliverable]}{r.deliverable === 'card_news' ? ` ${r.page_count}p` : ''}</td>
                    <td>{CHANNEL_LABELS[r.channel]}<div className="muted small">{r.formats.map(fmtFormat).join(', ')}</div></td>
                    <td><Badge tone={stageTone(r.stage)}>{STAGE_LABELS[r.stage]}</Badge></td>
                    <td>
                      {r.current ? (
                        <span className="row-gap">
                          v{r.current.version_no}
                          {r.current.locked && <Badge tone="good">잠금</Badge>}
                          {r.current.has_mock && <Badge tone="warning">모의 포함</Badge>}
                          {r.current.lint_ok === false && <Badge tone="serious">검사 차단</Badge>}
                        </span>
                      ) : <span className="muted">없음</span>}
                    </td>
                    <td className="muted small">{fmtDateTime(r.updated_at)}</td>
                    <td>
                      <button className="btn btn-sm" style={{ whiteSpace: 'nowrap' }} aria-label={`${r.title} 카피 열기`} disabled={r.id === draftId && !showForm}
                        onClick={() => { if (canLeave()) open(r.id); }}>{canEdit && COPY_STAGES.includes(r.stage) ? '카피 작성·수정' : '카피 보기'}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
