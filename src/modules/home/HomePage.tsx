import { useCallback, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Icon } from '../../components/layout/icons';
import { AiLogo, type AiName } from '../../components/ui/AiLogo';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { listCollabTasks } from '../../services/collabService';
import { RoomModeChanged, roomErrorText, runRoom, sendToRoom } from '../../services/roomService';
import type { CollabTaskRow, TaskStatus } from '../../types/collab';
import { TASK_STATUS_LABELS } from '../collaboration/collabLogic';
import { RoomModeNote } from '../collaboration/RoomModeNote';
import { RoomWorkPicker } from '../collaboration/RoomWork';
import { useAsyncData } from '../collaboration/useAsyncData';
import { useRoomMode } from '../collaboration/useRoomMode';
import { useWorkPicker } from '../collaboration/useWorkPicker';

const NEEDS_ME: TaskStatus[] = ['awaiting_approval', 'failed', 'on_hold'];
const WORKING: TaskStatus[] = ['in_progress', 'review', 'assigned', 'queued'];
const SHOWN = 5;
const AGENT: Record<string, AiName> = { 'gpt-main': 'gpt', 'gemini-main': 'gemini', 'claude-main': 'claude' };
/** 급한 상태부터, 같은 상태는 최근 것부터 */
const pick = (rows: CollabTaskRow[], order: TaskStatus[]) => rows.filter((r) => order.includes(r.status))
  .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.updated_at.localeCompare(a.updated_at));

/** 첫 화면: 지시 1줄 → 내가 확인할 일 → AI 가 하고 있는 일. 숫자·목록은 실제 작업 기록만 보여준다 */
export function HomePage() {
  const { profile } = useAuth();
  const canTalk = hasMinRole(profile, ROLE_RANK.editor);
  const navigate = useNavigate();
  const load = useCallback(() => listCollabTasks({ includeTest: false, statuses: [...NEEDS_ME, ...WORKING] }), []);
  const { data, error } = useAsyncData(load);
  const { mode, recheck } = useRoomMode();
  const modeKnown = mode === 'live' || mode === 'mock';
  const picker = useWorkPicker(mode);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  async function start(e: FormEvent) {
    e.preventDefault();
    if (!draft.trim() || busy || !modeKnown || !picker.ready) return;
    setBusy(true);
    setSendError(null);
    try {
      const id = await sendToRoom(draft.trim(), mode === 'live', null, picker.works);
      // 시작 요청이 실패해도 방은 이미 있으므로 이유를 들고 방으로 이동한다(방에서 이어하기 가능)
      const startError = await runRoom(id).then(() => null, roomErrorText);
      navigate(`/collaboration/room?id=${id}`, { state: { startError } });
    } catch (err) {
      setSendError(roomErrorText(err));
      if (err instanceof RoomModeChanged) recheck();
      setBusy(false);
    }
  }

  return (
    <div className="page home">
      <section className="hero">
        <h1>오늘은 무엇을 만들까요?</h1>
        {canTalk ? (
          <form className="hero-ask" onSubmit={(e) => void start(e)}>
            <textarea aria-label="지시" rows={2} maxLength={2000} value={draft} onChange={(e) => setDraft(e.target.value)}
              placeholder="예: 1월 스케일링 안내를 쇼츠로 만들어줘. 환자 정보는 적지 마십시오." />
            <div className="hero-foot">
              <span className="hero-ais"><AiLogo ai="gpt" /><AiLogo ai="gemini" /><AiLogo ai="claude" /><span className="muted small">셋이 단톡방에서 회의합니다</span></span>
              <button className="btn-round" aria-label="회의 시작" disabled={busy || !modeKnown || !picker.ready || !draft.trim()}><Icon name="send" /></button>
            </div>
            <RoomWorkPicker mode={mode} picker={picker} />
            <RoomModeNote mode={mode} onRecheck={recheck} />
          </form>
        ) : <p>편집자 이상만 지시할 수 있습니다.</p>}
        {sendError && <div className="alert alert-error" role="alert">{sendError}</div>}
      </section>

      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {!data && !error && <div className="loading">불러오는 중…</div>}
      {data && (
        <>
          <TaskList title="확인이 필요해요" empty="지금 확인할 일이 없습니다." rows={pick(data, NEEDS_ME)} icon="list" />
          <TaskList title="AI가 하고 있어요" empty="진행 중인 작업이 없습니다." rows={pick(data, WORKING)} icon="chat" />
        </>
      )}
    </div>
  );
}

function TaskList({ title, empty, rows, icon }: { title: string; empty: string; rows: CollabTaskRow[]; icon: 'list' | 'chat' }) {
  return (
    <section>
      <h2>{title} {rows.length > 0 && <span className="count">{rows.length}</span>}</h2>
      {rows.length === 0 && <p className="muted">{empty}</p>}
      <ul className="home-list">
        {rows.slice(0, SHOWN).map((t) => (
          <li key={t.id}>
            {t.assigned_agent && AGENT[t.assigned_agent] ? <AiLogo ai={AGENT[t.assigned_agent]} /> : <span className={`home-icon home-icon-${t.status}`}><Icon name={icon} /></span>}
            <div>
              <b>{t.title}</b>
              <div className="muted small">{TASK_STATUS_LABELS[t.status]}{t.assigned_agent_name && ` · ${t.assigned_agent_name}`} · {fmtDateTime(t.updated_at)}</div>
            </div>
            <Link className="btn" to={`/collaboration/${t.id}`} aria-label={`${t.title} 보기`}>보기</Link>
          </li>
        ))}
      </ul>
      {rows.length > SHOWN && <Link to="/collaboration">나머지 {rows.length - SHOWN}건 보기</Link>}
    </section>
  );
}
