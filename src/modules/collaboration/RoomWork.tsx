import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AiLogo, type AiName } from '../../components/ui/AiLogo';
import { Badge } from '../../components/ui/Badge';
import { getWorkOptions, roomErrorText, WORK_REASON, type RoomWork, type WorkAgent, type WorkOptions, type WorkRequest } from '../../services/roomService';
import { ROOM_WORK_TYPE_LABELS as LABELS } from '../settings/settingSchema';
import { TASK_STATUS_LABELS, taskStatusTone } from './collabLogic';

const AI: Record<WorkAgent, { logo: AiName; name: string }> = {
  'gpt-main': { logo: 'gpt', name: 'GPT' }, 'gemini-main': { logo: 'gemini', name: 'Gemini' }, 'claude-main': { logo: 'claude', name: 'Claude' },
};
const aiName = (code: string | null) => AI[code as WorkAgent]?.name ?? code ?? '관리자';

/** 결론 아래: 분석·전략·긴 글·글 수정을 골라 맡긴다. 누르기 전에는 아무것도 등록하지 않는다 */
export function RoomWorkStart({ taken, busy, onStart }: { taken: string[]; busy: boolean; onStart: (works: WorkRequest[]) => void }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<WorkOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, WorkAgent | ''>>({});

  const show = async () => {
    setOpen(true);
    setError(null);
    try {
      const o = await getWorkOptions();
      setOptions(o);
      if (!o) setError('글 제작 DB(20261231170000_ai_room_work.sql)가 아직 적용되지 않았습니다.');
      else if (!o.enabled) setError('운영 설정의 "단톡방 결론으로 글 제작"이 꺼져 있습니다.');
    } catch (e) {
      setError(roomErrorText(e));
    }
  };
  if (!open) return <button className="btn work-open" disabled={busy} onClick={() => void show()}>분석·전략·긴 글 맡기기</button>;

  const types = options?.enabled ? options.types.filter((t) => !taken.includes(t.code)) : [];
  const chosen = types.filter((t) => t.code in picks);
  const blockers = chosen.flatMap((t) => {
    const a = options?.agents.find((x) => x.code === (picks[t.code] || t.agent));
    return a?.blocker ? [`${t.label}: ${aiName(a.code)} — ${WORK_REASON[a.blocker] ?? a.blocker}. 다른 AI를 고르세요.`] : [];
  });
  const toggle = (code: string) => setPicks(({ [code]: had, ...rest }) => (had === undefined ? { ...rest, [code]: '' } : rest));

  return (
    <div className="room-made work-pick" role="group" aria-label="글 맡기기">
      {error && <p className="small error-cell">{error}</p>}
      {types.length > 0 && (
        <>
          <ul>
            {types.map((t) => {
              const picked = t.code in picks;
              const stats = t.stats?.[picks[t.code] || t.agent];
              return (
                <li key={t.code}>
                  <button type="button" role="checkbox" aria-checked={picked} disabled={!picked && chosen.length >= 3} onClick={() => toggle(t.code)}>{t.label}</button>
                  {picked && (
                    <select aria-label={`${t.label} 담당`} value={picks[t.code]} onChange={(e) => setPicks((p) => ({ ...p, [t.code]: e.target.value as WorkAgent | '' }))}>
                      <option value="">자동 ({aiName(t.agent)}{t.picked_by === 'performance' ? ', 검수 성적 기준' : ''})</option>
                      {options!.agents.map((a) => <option key={a.code} value={a.code} disabled={!!a.blocker}>{aiName(a.code)}{a.blocker ? ' (지금 불가)' : ''}</option>)}
                    </select>
                  )}
                  {picked && stats && <span className="muted small">최근 검수 {stats.reviews}건 · 평균 {stats.avg_score}점</span>}
                </li>
              );
            })}
          </ul>
          {blockers.map((b) => <p key={b} className="small error-cell">{b}</p>)}
          {!options!.worker_ready && <p className="small error-cell">자동 실행이 꺼져 있어 등록만 되고 시작되지 않습니다. 자동 실행 관리에서 켜야 합니다.</p>}
          <div className="row-gap wrap">
            <button className="btn btn-primary" disabled={busy || !chosen.length || blockers.length > 0}
              onClick={() => onStart(chosen.map((t) => (picks[t.code] ? { type: t.code, agent: picks[t.code] as WorkAgent } : { type: t.code })))}>OK, 글 쓰기</button>
            <span className="muted small">글을 쓰고 다른 AI가 검수할 때마다 비용이 듭니다. 관리자 승인 대기에서 멈추며 게시하지 않습니다.</span>
          </div>
        </>
      )}
      <button className="btn" onClick={() => { setOpen(false); setPicks({}); }}>닫기</button>
    </div>
  );
}

/** 맡긴 글 1건: 상태 → 검수 의견 → 결과 */
export function RoomWorkCard({ work: w }: { work: RoomWork }) {
  return (
    <section className="room-made work-card" aria-label={`${LABELS[w.type] ?? w.type} 작업`}>
      <div className="row-gap">
        <AiLogo ai={AI[w.agent]?.logo ?? 'gpt'} />
        <b>{LABELS[w.type] ?? w.type}</b>
        {w.task_status ? <Badge tone={taskStatusTone(w.task_status)}>{TASK_STATUS_LABELS[w.task_status]}</Badge> : <Badge tone="offline">작업 기록 없음</Badge>}
        <span className="muted small">{aiName(w.agent)} 담당{w.picked_by === 'performance' && ' (검수 성적 기준)'}{!!w.attempt_count && ` · 작성 ${w.attempt_count}/${w.max_attempts}회`}</span>
        {w.task_id && <Link className="btn" to={`/collaboration/${w.task_id}`}>{w.task_status === 'awaiting_approval' ? '확인하고 승인' : '작업 보기'}</Link>}
      </div>
      {w.problem && <p className="small error-cell">{w.problem}</p>}
      {w.review && (
        <p className="small"><b>{aiName(w.review.agent)} 검수 {w.review.passed ? '통과' : '불합격'}{w.review.score != null && ` · ${w.review.score}점`}</b> {w.review.comment}</p>
      )}
      {w.text && (
        <details><summary>결과 보기{w.incomplete && ' (길이 제한으로 끝이 잘림)'}</summary><div className="pre-wrap">{w.text}</div></details>
      )}
    </section>
  );
}
