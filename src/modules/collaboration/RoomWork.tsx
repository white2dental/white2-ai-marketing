import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AiLogo, type AiName } from '../../components/ui/AiLogo';
import { Badge } from '../../components/ui/Badge';
import type { BadgeTone } from '../../components/ui/badgeTone';
import { WORK_REASON, type RoomWork, type WorkAgent } from '../../services/roomService';
import { TASK_STATUS_LABELS, taskStatusTone } from './collabLogic';
import type { RoomMode } from './useRoomMode';
import { ROOM_WORK_TYPE_LABELS as LABELS } from '../settings/settingSchema';
import type { WorkPicker } from './useWorkPicker';

const AI: Record<WorkAgent, { logo: AiName; name: string }> = {
  'gpt-main': { logo: 'gpt', name: 'GPT' }, 'gemini-main': { logo: 'gemini', name: 'Gemini' }, 'claude-main': { logo: 'claude', name: 'Claude' },
};
const AGENTS = Object.keys(AI) as WorkAgent[];
const aiName = (code: string | null) => AI[code as WorkAgent]?.name ?? code ?? '관리자';

/** 회의만 할지, 회의가 끝나면 글까지 만들지 고른다 */
export function RoomWorkPicker({ mode, picker }: { mode: RoomMode; picker: WorkPicker }) {
  const { on, setOn, options, error, picks, toggle, setAgent } = picker;
  return (
    <div className="work-pick">
      <div className="work-modes" role="radiogroup" aria-label="실행 방식">
        <button type="button" role="radio" aria-checked={!on} onClick={() => setOn(false)}>회의만</button>
        <button type="button" role="radio" aria-checked={on} disabled={mode !== 'live'} onClick={() => setOn(true)}>제작 실행</button>
        <span className="muted small">{mode === 'live' ? (on ? '회의가 끝나면 글을 만들고 다른 AI가 검수합니다' : '의견과 결론만 받습니다') : '제작 실행은 실제 AI 회의에서만 됩니다'}</span>
      </div>
      {on && error && <p className="small error-cell">{error}</p>}
      {on && options && !options.enabled && <p className="small error-cell">운영 설정의 "AI 단톡방 제작 실행"이 꺼져 있습니다.</p>}
      {on && options?.enabled && (
        <>
          <ul className="work-types">
            {options.types.map((t) => {
              const picked = t.code in picks;
              if (!t.integrated) return <li key={t.code} className="muted">{t.label} <Badge tone="offline">미연동</Badge></li>;
              const best = t.agent && t.stats?.[picks[t.code] || t.agent];
              return (
                <li key={t.code}>
                  <button type="button" role="checkbox" aria-checked={picked} disabled={!picked && Object.keys(picks).length >= 3} onClick={() => toggle(t.code)}>{t.label}</button>
                  {picked && (
                    <>
                      <select aria-label={`${t.label} 담당`} value={picks[t.code]} onChange={(e) => setAgent(t.code, e.target.value as WorkAgent | '')}>
                        <option value="">자동 ({aiName(t.agent)}{t.picked_by === 'performance' ? ', 검수 성적 기준' : ''})</option>
                        {options.agents.map((a) => <option key={a.code} value={a.code} disabled={!!a.blocker}>{aiName(a.code)}{a.blocker ? ' (지금 불가)' : ''}</option>)}
                      </select>
                      {best && <span className="muted small">최근 검수 {best.reviews}건 · 평균 {best.avg_score}점</span>}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {picker.blockers.map((b) => <p key={b} className="small error-cell">{b}</p>)}
          {!options.worker_ready && <p className="small error-cell">자동 실행이 꺼져 있어 작업이 등록만 되고 시작되지 않습니다. 자동 실행 관리에서 켜야 합니다.</p>}
          <p className="muted small">최대 3개까지 고릅니다. 글을 쓰고 검수할 때마다 회의와 별도로 비용이 들고, 정한 한도에 닿으면 멈춥니다. 마지막은 관리자 승인이며 게시되지 않습니다. 이미지·영상은 <Link to="/content-studio">콘텐츠 제작</Link>에서 만듭니다.</p>
        </>
      )}
    </div>
  );
}

const STATE: Record<RoomWork['status'], [string, BadgeTone]> = {
  waiting: ['회의가 끝나면 등록', 'info'], registered: ['등록됨', 'info'], blocked: ['등록 막힘', 'critical'], cancelled: ['취소됨', 'offline'],
};

/** 방에서 맡긴 작업 1건: 상태 → 검수 의견 → 결과 */
export function RoomWorkCard({ work: w, canRetry, onRetry }: { work: RoomWork; canRetry: boolean; onRetry: (w: RoomWork, agent: WorkAgent) => void }) {
  const [picked, setAgent] = useState<WorkAgent | null>(null);
  const agent = picked ?? w.agent;
  const [text, tone] = w.task_status ? [TASK_STATUS_LABELS[w.task_status], taskStatusTone(w.task_status)] : STATE[w.status];
  return (
    <section className="work-card" aria-label={`${LABELS[w.type] ?? w.type} 작업`}>
      <div className="row-gap wrap">
        <AiLogo ai={AI[w.agent]?.logo ?? 'gpt'} />
        <b>{LABELS[w.type] ?? w.type}</b>
        <Badge tone={tone}>{text}</Badge>
        <span className="muted small">{aiName(w.agent)} 담당{w.picked_by === 'performance' && ' (검수 성적 기준)'}{!!w.attempt_count && ` · 작성 ${w.attempt_count}/${w.max_attempts}회`}</span>
        {w.task_id && <Link className="btn" to={`/collaboration/${w.task_id}`}>{w.task_status === 'awaiting_approval' ? '확인하고 승인' : '작업 보기'}</Link>}
      </div>
      {w.reason && <p className="small error-cell">{WORK_REASON[w.reason] ?? w.reason}.</p>}
      {w.problem && <p className="small error-cell">{w.problem}</p>}
      {w.review && (
        <p className="small"><b>{aiName(w.review.agent)} 검수 {w.review.passed ? '통과' : '불합격'}{w.review.score != null && ` · ${w.review.score}점`}</b> {w.review.comment}</p>
      )}
      {w.text && (
        <details><summary>결과 보기{w.incomplete && ' (길이 제한으로 끝이 잘림)'}</summary><div className="pre-wrap">{w.text}</div></details>
      )}
      {w.status === 'blocked' && canRetry && (
        <div className="row-gap">
          <select aria-label="다시 맡길 AI" value={agent} onChange={(e) => setAgent(e.target.value as WorkAgent)}>
            {AGENTS.map((a) => <option key={a} value={a}>{aiName(a)}</option>)}
          </select>
          <button className="btn" onClick={() => onRetry(w, agent)}>다시 등록</button>
        </div>
      )}
    </section>
  );
}
