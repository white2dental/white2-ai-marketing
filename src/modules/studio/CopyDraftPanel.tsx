import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import { Panel } from '../../components/ui/Panel';
import { CHANNEL_LABELS, STAGE_LABELS, fmtFormat } from '../../lib/studio/formats';
import { LINT_LABELS } from '../../lib/studio/lint';
import type { StudioDetail } from '../../lib/studio/types';
import { getStudio, updatePlan } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';
import { useAsyncData } from '../collaboration/useAsyncData';
import { COPY_STAGES, copyDraftOf, copyIssues, copyLines, type CopyDraft } from './studioLogic';

interface Props {
  contentId: string;
  canEdit: boolean;
  justCreated: boolean;
  onDirty: (dirty: boolean) => void;
  onSaved: () => void;
  onLeave: (e: MouseEvent) => void;
  onClose: () => void;
}

/** 목록 화면에서 바로 쓰는 카피 초안(수동 입력). 저장 위치는 상세 화면 "의뢰·기획" 탭과 같은 기획·콘셉트 */
export function CopyDraftPanel(props: Props) {
  const { contentId } = props;
  const load = useCallback(() => getStudio(contentId), [contentId]);
  const q = useAsyncData(load);
  const close = <button type="button" className="btn btn-sm" onClick={props.onClose}>닫기</button>;
  if (q.error) {
    return (
      <Panel title="카피 초안" actions={close}>
        <div className="alert alert-error" role="alert">의뢰를 열 수 없습니다. {q.error.message}</div>
        <button type="button" className="btn" disabled={q.loading} onClick={q.reload}>다시 시도</button>
      </Panel>
    );
  }
  if (!q.data) return <Panel title="카피 초안" actions={close}><div className="loading">불러오는 중…</div></Panel>;
  return <DraftForm {...props} d={q.data} />;
}

const same = (a: CopyDraft, b: CopyDraft) => a.message === b.message && a.copy === b.copy;

function DraftForm({ d, contentId, canEdit, justCreated, onDirty, onSaved, onLeave, onClose }: Props & { d: StudioDetail }) {
  const [b, setB] = useState(d.brief);
  const base = copyDraftOf(b);
  const [draft, setDraft] = useState<CopyDraft>(base);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const [conflict, setConflict] = useState<StudioDetail['brief'] | null>(null);
  const editable = canEdit && COPY_STAGES.includes(b.stage);
  const dirty = !same(draft, base);
  const issues = copyIssues(draft, b);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const edit = (patch: Partial<CopyDraft>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next: CopyDraft = { message: draft.message.trim(), copy: copyLines(draft.copy).join('\n') };
      // 저장 함수는 기획·콘셉트를 통째로 바꾸므로, 최신 값을 읽어 다른 항목(요약·구성·시각 콘셉트)을 보존한다
      const latest = (await getStudio(contentId)).brief;
      const theirs = copyDraftOf(latest);
      if (!COPY_STAGES.includes(latest.stage)) {
        throw new DataError('invalid', `이미 ${STAGE_LABELS[latest.stage]} 단계로 넘어가 카피 초안을 저장할 수 없습니다. 입력한 내용은 저장되지 않았습니다.`);
      }
      if (!same(theirs, base) && !same(theirs, next)) {
        setConflict(latest);
        return;
      }
      const plan = { ...latest.plan, key_message: next.message };
      const concept = { ...latest.concept, copy: copyLines(next.copy) };
      await updatePlan(contentId, plan, concept);
      setB({ ...latest, plan, concept });
      setDraft(next);
      setSaved(true);
      onSaved();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };
  const loadLatest = () => {
    if (!conflict) return;
    setB(conflict);
    setDraft(copyDraftOf(conflict));
    setConflict(null);
  };

  return (
    <Panel title={`카피 초안 — ${d.content.title}`}
      subtitle={`${CHANNEL_LABELS[b.channel]} · ${b.formats.map(fmtFormat).join(', ')} · ${STAGE_LABELS[b.stage]} 단계 · 목적: ${b.purpose}`}
      actions={<button type="button" className="btn btn-sm" disabled={busy} onClick={onClose}>닫기</button>}>
      {justCreated && !saved && <div className="alert alert-success" role="status">의뢰를 등록했습니다. 이어서 카피 초안을 입력하십시오.</div>}
      {saved && <div className="alert alert-success" role="status">카피 초안을 저장했습니다. 아래 목록에서 언제든 다시 열 수 있습니다.</div>}
      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {conflict && (
        <div className="alert alert-warning" role="alert">
          다른 화면에서 이 카피가 먼저 수정되어 저장하지 않았습니다. 필요한 문구를 복사해 둔 뒤 최신 내용을 불러오십시오.{' '}
          <button type="button" className="btn btn-sm" onClick={loadLatest}>최신 내용 불러오기(내 입력 버림)</button>
        </div>
      )}
      <p className="muted small">자동 카피 생성은 미연동입니다. 직접 입력하십시오. 환자 이름·연락처 등 식별 정보와 확인되지 않은 실적·효과는 쓰지 마십시오.</p>
      <div className="form-grid">
        <label className="span-2">핵심 메시지<input disabled={!editable || busy} value={draft.message} onChange={(e) => edit({ message: e.target.value })} /></label>
        <label className="span-2">카피 초안(한 줄에 하나)<textarea rows={6} autoFocus disabled={!editable || busy} value={draft.copy} onChange={(e) => edit({ copy: e.target.value })} /></label>
      </div>
      {editable && issues.length > 0 && (
        <div className="alert alert-warning">
          <b>참고 검사</b> 초안은 저장할 수 있지만, 제작·승인 전에 고쳐야 합니다.
          <ul className="compact-list">{issues.map((i, k) => <li key={k}>{LINT_LABELS[i.code]}: {String(i.detail)}</li>)}</ul>
        </div>
      )}
      <div className="row-gap">
        {editable
          ? <button type="button" className="btn btn-primary" disabled={busy || !dirty || !!conflict} onClick={() => void save()}>{busy ? '저장 중…' : '카피 저장'}</button>
          : <span className="muted small">{canEdit ? '제작 단계 이후에는 카피 초안을 수정할 수 없습니다.' : '편집자 이상만 수정할 수 있습니다.'}</span>}
        <Link className="btn" to={`/content-studio/${contentId}`} onClick={onLeave}>기획·제작 화면으로</Link>
      </div>
    </Panel>
  );
}
