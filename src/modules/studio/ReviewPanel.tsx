import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ASSET_INTEGRITY_LABELS, DEFAULT_REVIEW_POLICY, gateReasonLabel, LINT_LABELS, reviewShortfalls, reviewTotal } from '../../lib/studio/lint';
import { REVIEW_CRITERIA, type ReviewCriterion, type StudioDetail } from '../../lib/studio/types';
import { decide, submitReview } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';
import { CRITERIA_LABELS } from './studioLogic';

/** 검수(9개 항목) + 승인 게이트 + 관리자 결정. 불합격·미검수·모의 포함 버전은 승인 불가(서버가 강제) */
export function ReviewPanel({ d, canReview, canDecide, onChanged }: { d: StudioDetail; canReview: boolean; canDecide: boolean; onChanged: () => void }) {
  const current = d.versions.find((v) => v.id === d.content.current_version_id) ?? null;
  const [scores, setScores] = useState<Record<ReviewCriterion, number>>(() => Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 90])) as Record<ReviewCriterion, number>);
  const [passed, setPassed] = useState(true);
  const [issues, setIssues] = useState('');
  const [fatal, setFatal] = useState('');
  const [comment, setComment] = useState('');
  const [decision, setDecision] = useState<'approve' | 'changes' | 'reject'>('changes');
  const [rating, setRating] = useState(0);
  const [dComment, setDComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const policy = d.gate?.policy ?? DEFAULT_REVIEW_POLICY;
  const total = reviewTotal(scores, REVIEW_CRITERIA) ?? 0;
  const fatalList = fatal.split('\n').map((s) => s.trim()).filter(Boolean);
  const shortfalls = reviewShortfalls(scores, REVIEW_CRITERIA, fatalList.length, policy);
  const passBlocked = passed && shortfalls.length > 0;
  const inReview = d.brief.stage === 'review';
  const reviews = current ? d.reviews.filter((r) => r.version_id === current.id) : [];

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Panel title="승인 게이트" subtitle={current ? `현재 버전 v${current.version_no}${current.variant_label ? ` (${current.variant_label})` : ''}` : '버전 없음'}>
        {!d.gate ? <div className="muted">저장된 버전이 없습니다.</div> : (
          <>
            {(d.brief.stage === 'approved' || d.brief.stage === 'withdrawn') ? (
              <div className={`alert ${d.brief.stage === 'approved' ? 'alert-success' : 'alert-warning'}`}>
                {d.brief.stage === 'approved' ? '승인 완료 · 이 버전은 잠겨 있습니다(발행 가능 여부는 아래 발행 준비에서 다시 판정).' : '승인이 철회되었습니다. 수정 단계에서 새 버전을 만들어 다시 검수받아야 합니다.'}
              </div>
            ) : (
            <div className={`alert ${d.gate.ok ? 'alert-success' : 'alert-warning'}`}>
              {d.gate.ok ? '승인 가능: 서버 검사 통과 · 자산 무결성 확인 · 작성자 외 합격 검수 2건(AI 교차 검수 + 사람 시각 검수) · 불합격 없음 · 모의 없음' : (
                <>승인 불가 사유: {d.gate.reasons.map(gateReasonLabel).join(', ')}</>
              )}
            </div>
            )}
            <div className="muted small">
              합격 기준(서버 판정): 9개 항목 평균 {policy.pass_score}점 이상 · 한글·의료광고·가격 원문 {policy.critical_min}점 이상 · 나머지 항목 {policy.criterion_min}점 이상 · 치명 결함 없음
              <br />합격 검수자 {d.gate.passing_reviewers}명 · AI {d.gate.agent_reviewers} · 사람 {d.gate.human_reviewers ?? 0}
            </div>
            {(d.gate.integrity?.length ?? 0) > 0 && (
              <ul className="compact-list">
                {d.gate.integrity!.map((i) => <li key={i.asset_id}>자산 {i.asset_id.slice(0, 8)} · {ASSET_INTEGRITY_LABELS[i.code] ?? i.code}</li>)}
              </ul>
            )}
            {d.gate.lint.issues.length > 0 && (
              <ul className="compact-list">
                {d.gate.lint.issues.map((i, k) => <li key={k}>{i.severity === 'block' ? '차단' : '경고'} · {LINT_LABELS[i.code] ?? i.code}{typeof i.detail === 'string' ? `: ${i.detail}` : ''}</li>)}
              </ul>
            )}
          </>
        )}
      </Panel>

      <Panel title="검수 기록" subtitle="GPT·Claude·관리자 검수. 작성자는 자기 결과물을 검수할 수 없습니다.">
        {error && <div className="alert alert-error" role="alert">{error.message}</div>}
        {reviews.length === 0 ? <div className="muted">현재 버전 검수 기록이 없습니다.</div> : (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>검수자</th><th>결과</th><th>점수</th><th>의견</th><th>시각</th></tr></thead>
              <tbody>
                {reviews.map((r) => (
                  <tr key={r.id}>
                    <td>{r.reviewer_agent ?? '관리자'}</td>
                    <td><Badge tone={r.passed ? 'good' : 'critical'}>{r.passed ? '합격' : '불합격'}</Badge></td>
                    <td>{r.total_score}</td>
                    <td className="small">{r.comment}{r.issues.length > 0 && <div className="muted">지적 {r.issues.length}건</div>}</td>
                    <td className="muted small">{fmtDateTime(r.reviewed_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {canReview && inReview && current && (
          <div className="form-grid">
            {REVIEW_CRITERIA.map((k) => (
              <label key={k}>{CRITERIA_LABELS[k]} ({scores[k]})
                <input type="range" min={0} max={100} value={scores[k]} onChange={(e) => setScores({ ...scores, [k]: Number(e.target.value) })} />
              </label>
            ))}
            <label>판정
              <select value={passed ? 'pass' : 'fail'} onChange={(e) => setPassed(e.target.value === 'pass')}>
                <option value="pass">합격</option>
                <option value="fail">불합격</option>
              </select>
            </label>
            <label>지적 사항(한 줄에 하나)<textarea rows={2} value={issues} onChange={(e) => setIssues(e.target.value)} /></label>
            <label>치명 결함(있으면 합격 불가)<textarea rows={2} value={fatal} onChange={(e) => setFatal(e.target.value)} placeholder="예: 가격 숫자 오기, 의료진 얼굴 변형" /></label>
            <label className="span-2">의견<input value={comment} maxLength={2000} onChange={(e) => setComment(e.target.value)} /></label>
            {passBlocked && (
              <div className="alert alert-warning span-2">합격으로 기록할 수 없습니다: {shortfalls.map(gateReasonLabel).join(', ')}</div>
            )}
            <div className="span-2 row-gap">
              <span>평균 {total}점(서버 계산)</span>
              <button className="btn btn-primary" disabled={busy || passBlocked}
                onClick={() => run(() => submitReview(current.id, scores, passed, issues.split('\n').map((s) => s.trim()).filter(Boolean), fatalList, comment))}>검수 기록</button>
            </div>
          </div>
        )}
      </Panel>

      {canDecide && inReview && current && (
        <Panel title="관리자 최종 결정" subtitle="승인하면 이 버전은 잠기고(수정·삭제 불가) 납품 가능 상태가 됩니다. 외부 발행은 Phase 5(미구현).">
          <div className="form-grid">
            <label>결정
              <select value={decision} onChange={(e) => setDecision(e.target.value as typeof decision)}>
                <option value="approve" disabled={!d.gate?.ok}>승인{d.gate?.ok ? '' : ' (게이트 미통과)'}</option>
                <option value="changes">수정 요청</option>
                <option value="reject">반려</option>
              </select>
            </label>
            <label>평가(선택)
              <select value={rating} onChange={(e) => setRating(Number(e.target.value))}>
                <option value={0}>-</option>
                {[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n}점</option>)}
              </select>
            </label>
            <label className="span-2">의견<input value={dComment} maxLength={2000} onChange={(e) => setDComment(e.target.value)} /></label>
            <div className="span-2 row-gap">
              <button className={`btn ${decision === 'reject' ? 'btn-danger' : 'btn-primary'}`} disabled={busy || (decision === 'approve' && !d.gate?.ok)}
                onClick={() => run(() => decide(current.id, decision, dComment, rating || null))}>결정 기록</button>
            </div>
          </div>
        </Panel>
      )}
    </>
  );
}
