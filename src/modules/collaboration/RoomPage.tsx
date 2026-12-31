import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { DataError } from '../../services/errors';
import { listRoomMessages, listRooms, runRoom, sendToRoom, stopRoom, type Room, type RoomMessage, type RoomSpeaker } from '../../services/roomService';

const WHO: Record<RoomSpeaker, { name: string; role: string; mark: string }> = {
  owner: { name: '관리자', role: '지시', mark: '나' },
  gpt: { name: 'GPT', role: '팀장 · 기획', mark: 'G' },
  gemini: { name: 'Gemini', role: '비판', mark: '✦' },
  claude: { name: 'Claude', role: '분석 · 보완', mark: 'C' },
};
const STATUS: Record<Room['status'], string> = { queued: '회의 여는 중', running: '회의 중', idle: '회의 끝', stopped: '중지됨', failed: '중단됨' };
const POLL_MS = 1500;
/** 대기 10초·진행 2분을 넘기면 서버가 멈춘 것으로 보고 이어하기를 보여준다(진행권 만료와 같은 시간) */
const isStuck = (r: Room, now: number) => {
  const age = now - Date.parse(r.updated_at);
  return r.status === 'failed' || (r.status === 'queued' && age > 10_000) || (r.status === 'running' && age > 120_000);
};
const msg = (e: unknown) => (e instanceof DataError && e.kind === 'schema_missing'
  ? 'AI 단톡방 DB(20261231000100_ai_rooms.sql)가 아직 적용되지 않았습니다. docs/AI_ROOM.md 를 참고하십시오.'
  : e instanceof Error ? e.message : String(e));

export function RoomPage() {
  const { profile } = useAuth();
  const canTalk = hasMinRole(profile, ROLE_RANK.editor);
  const [params, setParams] = useSearchParams();
  const roomId = params.get('id');
  const [rooms, setRooms] = useState<Room[] | null>(null);
  const [loaded, setLoaded] = useState<{ id: string; list: RoomMessage[] } | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const [tick, setTick] = useState(0);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const room = rooms?.find((r) => r.id === roomId) ?? null;
  const live = room?.status === 'queued' || room?.status === 'running';
  const messages = loaded && loaded.id === roomId ? loaded.list : [];

  // 회의 중에는 1.5초마다, 아니면 필요할 때만 다시 읽는다
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let again = false;
      try {
        const [rs, ms] = await Promise.all([listRooms(), roomId ? listRoomMessages(roomId) : Promise.resolve([])]);
        if (!alive) return;
        setRooms(rs);
        setLoaded(roomId ? { id: roomId, list: ms } : null);
        setCheckedAt(Date.now());
        setLoadError(null);
        const s = rs.find((r) => r.id === roomId)?.status;
        again = s === 'queued' || s === 'running';
      } catch (e) {
        if (!alive) return;
        setLoadError(msg(e));
        again = !(e instanceof DataError && (e.kind === 'schema_missing' || e.kind === 'forbidden'));
      }
      if (again) timer = setTimeout(() => void load(), POLL_MS);
    };
    void load();
    return () => { alive = false; clearTimeout(timer); };
  }, [roomId, tick]);

  // 페이지는 두고 대화 칸만 맨 아래로 내린다
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [roomId, messages.length, room?.speaking]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  const send = () => {
    const body = draft.trim();
    if (!body || busy || live) return;
    void act(async () => {
      const id = await sendToRoom(body, roomId);
      setDraft('');
      setParams({ id });
      await runRoom(id);
    });
  };
  // 한글 조합 중 Enter 는 글자 확정이므로 보내지 않는다
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>AI 단톡방</h1>
          <p className="muted">한 번 말하면 GPT가 기획하고, Gemini가 비판하고, Claude가 보완한 뒤 GPT가 결론을 정리합니다.</p>
        </div>
        <Link className="btn" to="/collaboration">공동 작업실</Link>
      </div>
      <div className="alert alert-warning" role="note">
        <b>1단계 · 모의 회의</b> — 실제 AI 3개는 <b>미연동</b>입니다. 지금 나오는 답은 정해진 시험 문장이며 비용이 없습니다.
      </div>
      {(loadError || error) && <div className="alert alert-error" role="alert">{loadError ?? error}</div>}

      <div className="room">
        <aside className="room-list">
          <button className="btn" disabled={!roomId} onClick={() => { setError(null); setParams({}); }}>+ 새 대화방</button>
          {rooms?.length === 0 && <p className="muted small">아직 대화방이 없습니다.</p>}
          {rooms?.map((r) => (
            <button key={r.id} className="room-item" aria-current={r.id === roomId} onClick={() => { setError(null); setParams({ id: r.id }); }}>
              <b>{r.title}</b>
              <span className="muted small">{STATUS[r.status]} · {fmtDateTime(r.updated_at)}</span>
            </button>
          ))}
        </aside>

        <section className="room-chat" aria-label="대화">
          <header className="room-head">
            <span className="room-faces" aria-hidden="true">{(['gpt', 'gemini', 'claude'] as const).map((s) => <Face key={s} s={s} />)}</span>
            <div>
              <b>{room?.title ?? '새 대화방'}</b>
              <div className="muted small" role="status">
                {room ? (live && room.speaking ? `${WHO[room.speaking].name}가 정리 중…` : STATUS[room.status]) : 'GPT · Gemini · Claude'}
              </div>
            </div>
            <div className="row-gap room-actions">
              {room && canTalk && isStuck(room, checkedAt) && <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => runRoom(room.id))}>이어하기</button>}
              {room && canTalk && live && <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => stopRoom(room.id))}>회의 중지</button>}
            </div>
          </header>

          <div className="room-log" ref={logRef}>
            {!roomId && <p className="muted">무엇을 할지 한 줄로 적어 주세요. 예: 1월 임플란트 상담 안내 카드뉴스 방향을 정해줘</p>}
            {roomId && rooms && !room && <p className="muted">대화방을 찾을 수 없습니다.</p>}
            {messages.map((m) => (
              <div key={`${m.round}-${m.turn}`} className={`bubble-row ${m.speaker === 'owner' ? 'mine' : ''}`}>
                <Face s={m.speaker} />
                <div>
                  <div className="bubble-head">
                    <b>{WHO[m.speaker].name}</b> <span className="muted small">{m.kind === 'conclusion' ? '팀장 · 결론' : WHO[m.speaker].role}</span>
                    {m.is_mock && <Badge tone="offline">모의</Badge>}
                  </div>
                  <div className={`bubble bubble-${m.speaker} pre-wrap ${m.kind === 'conclusion' ? 'bubble-final' : ''}`}>{m.body}</div>
                  <div className="muted small">{fmtDateTime(m.created_at)}</div>
                </div>
              </div>
            ))}
            {live && room?.speaking && (
              <div className="bubble-row"><Face s={room.speaking} /><div className={`bubble bubble-${room.speaking}`} aria-hidden="true">···</div></div>
            )}
            {room?.status === 'failed' && <p className="small error-cell">회의가 중간에 멈췄습니다({room.error_code}). 이어하기를 누르면 다음 발언부터 계속합니다.</p>}
          </div>

          {canTalk ? (
            <form className="room-form" onSubmit={(e) => { e.preventDefault(); send(); }}>
              <textarea aria-label="할 말" rows={2} maxLength={2000} value={draft} disabled={live} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey}
                placeholder={live ? '회의 진행 중…' : '안건을 적어 주세요 (Enter 보내기, Shift+Enter 줄바꿈). 환자 정보는 적지 마십시오.'} />
              <button className="btn btn-primary" disabled={busy || live || !draft.trim()}>{roomId ? '보내기' : '회의 시작'}</button>
            </form>
          ) : <p className="muted small room-form">편집자 이상만 말할 수 있습니다.</p>}
        </section>
      </div>
    </div>
  );
}

function Face({ s }: { s: RoomSpeaker }) {
  return <span className={`face face-${s}`} aria-hidden="true">{WHO[s].mark}</span>;
}
