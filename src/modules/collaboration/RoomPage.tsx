import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { AiLogo } from '../../components/ui/AiLogo';
import { Badge } from '../../components/ui/Badge';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { DataError } from '../../services/errors';
import { preparePostFromRoom } from '../../services/publishService';
import { confirmDraft, isConfirm, isOkay, listRoomMessages, listRoomProductions, listRooms, listRoomWorks, produceFromRoom, reviseDraft, RoomModeChanged, roomErrorText, runRoom, sendToRoom, startRoomWorks, stopRoom, type Room, type RoomMessage, type RoomSpeaker, type RoomWork } from '../../services/roomService';
import { listCampaigns } from '../../services/studioService';
import { RoomModeNote } from './RoomModeNote';
import { canConfirm, canRevise, type Production } from './roomDraftState';
import { RoomProductionCard } from './RoomProductionCard';
import { RoomWorkCard, RoomWorkStart } from './RoomWork';
import { useRoomMode } from './useRoomMode';

const WHO: Record<RoomSpeaker, { name: string; role: string }> = {
  owner: { name: '관리자', role: '의견' },
  gpt: { name: 'GPT', role: '기획 · 제안 · 개선안' },
  gemini: { name: 'Gemini', role: '비판 · 제안 · 수정안' },
  claude: { name: 'Claude', role: '보완 · 제안' },
};
const AIS = ['gpt', 'gemini', 'claude'] as const;
/** 실제 회의가 멈춘 이유 (서버가 남기는 정해진 코드) */
const STOPPED: Record<string, string> = {
  KEY_MISSING: '서버에 이 AI의 키가 등록되지 않았습니다.',
  PROVIDER_AUTH: '서버에 등록된 이 AI의 키가 올바르지 않거나 권한이 없습니다. 키를 다시 등록하고 게시해 주세요.',
  ROOM_DISABLED: '운영 설정에서 실제 회의가 꺼져 있습니다.',
  EMERGENCY_STOP: '비상 정지가 켜져 있습니다.',
  MODEL_NOT_CONFIGURED: '이 AI의 모델이나 가격이 등록되지 않았습니다.',
  BUDGET_NOT_CONFIGURED: '예산 한도가 정해지지 않았습니다. 운영 설정에서 이 AI의 월 한도까지 확인해 주세요.',
  MEETING_LIMIT: '회의 1번 한도에 도달했습니다.',
  ROOM_MONTHLY_LIMIT: '단톡방 월 한도에 도달했습니다.',
  PER_CALL_LIMIT: '1회 호출 한도를 넘습니다.',
  DAILY_LIMIT: '하루 예산 한도에 도달했습니다.',
  MONTHLY_LIMIT: '월 예산 한도에 도달했습니다.',
  PLATFORM_MONTHLY_LIMIT: '이 AI의 월 예산 한도에 도달했습니다.',
};
const STATUS: Record<Room['status'], string> = { queued: '회의 여는 중', running: '회의 중', idle: '회의 끝', stopped: '중지됨', failed: '중단됨' };
const POLL_MS = 1500;
/** 제작은 몇 분 걸리므로 조금 천천히 확인한다 */
const PRODUCING_POLL_MS = 5_000;
const WORK_POLL_MS = 10_000;
const WORKING = ['queued', 'assigned', 'in_progress', 'review'];
/** 제작 상태. 이 조회가 실패해도 대화는 보여준다 */
async function loadProductions(roomId: string): Promise<Production[] | null> {
  try {
    const list = await listRoomProductions(roomId);
    const camps = list?.some((p) => p.campaign_id) ? await listCampaigns() : [];
    return list?.map((p) => ({ ...p, campaign: camps.find((c) => c.id === p.campaign_id) ?? null })) ?? null;
  } catch {
    return null;
  }
}
/** 대기 10초·진행 2분을 넘기면 서버가 멈춘 것으로 보고 이어하기를 보여준다(진행권 만료와 같은 시간) */
const isStuck = (r: Room, now: number) => {
  const age = now - Date.parse(r.updated_at);
  return r.status === 'failed' || (r.status === 'queued' && age > 10_000) || (r.status === 'running' && age > 120_000);
};

export function RoomPage() {
  const { profile } = useAuth();
  const navigate = useNavigate();
  const canTalk = hasMinRole(profile, ROLE_RANK.editor);
  const canApprove = hasMinRole(profile, ROLE_RANK.admin);
  const [params, setParams] = useSearchParams();
  const roomId = params.get('id');
  const { mode, recheck } = useRoomMode();
  const modeKnown = mode === 'live' || mode === 'mock';
  const [rooms, setRooms] = useState<Room[] | null>(null);
  const [loaded, setLoaded] = useState<{ id: string; list: RoomMessage[]; made: Production[] | null; works: RoomWork[] | null } | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const [tick, setTick] = useState(0);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  /** 초안이 있을 때 하는 말의 뜻. null = 기본값(확정 전이면 고치기, 확정 뒤면 새 회의) */
  const [target, setTarget] = useState<'draft' | 'meeting' | null>(null);
  // 첫 화면에서 보낸 지시가 시작되지 않은 이유. 회의가 아직 대기 중일 때만 보여준다
  const startError = (useLocation().state as { startError?: string | null } | null)?.startError;
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const room = rooms?.find((r) => r.id === roomId) ?? null;
  const live = room?.status === 'queued' || room?.status === 'running';
  const messages = loaded && loaded.id === roomId ? loaded.list : [];
  const made = loaded && loaded.id === roomId ? loaded.made : null;
  const works = loaded && loaded.id === roomId ? loaded.works : null;

  // 이번 회의에서 나온 초안. 고칠 수 있으면 입력칸의 말은 수정 요청이 된다
  const draftOf = room?.status === 'idle' ? made?.find((p) => p.round === room.round) ?? null : null;
  const revisable = canRevise(draftOf);
  const revising = revisable && (target ? target === 'draft' : !draftOf?.confirmed_at);

  // 회의 중에는 1.5초마다, 아니면 필요할 때만 다시 읽는다
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let again = 0;
      try {
        const [rs, ms, made, works] = await Promise.all([listRooms(), roomId ? listRoomMessages(roomId) : [], roomId ? loadProductions(roomId) : null, roomId ? listRoomWorks(roomId).catch(() => null) : null]);
        if (!alive) return;
        setRooms(rs);
        setLoaded(roomId ? { id: roomId, list: ms, made, works } : null);
        setCheckedAt(Date.now());
        setLoadError(null);
        const r = rs.find((x) => x.id === roomId);
        const justEnded = r?.status === 'idle' && r.is_live && made && !made.some((p) => p.round === r.round) && Date.now() - Date.parse(r.updated_at) < 15_000;
        if (r?.status === 'queued' || r?.status === 'running' || justEnded) again = POLL_MS;
        else if (made?.some((p) => p.campaign && ['producing', 'checking'].includes(p.campaign.status))) again = PRODUCING_POLL_MS;
        else if (works?.some((w) => WORKING.includes(w.task_status ?? ''))) again = WORK_POLL_MS;
      } catch (e) {
        if (!alive) return;
        setLoadError(roomErrorText(e));
        again = e instanceof DataError && (e.kind === 'schema_missing' || e.kind === 'forbidden') ? 0 : POLL_MS;
      }
      if (again) timer = setTimeout(() => void load(), again);
    };
    void load();
    return () => { alive = false; clearTimeout(timer); };
  }, [roomId, tick]);

  // 페이지는 두고 대화 칸만 맨 아래로 내린다. 초안 이미지는 늦게 뜨므로 뜬 뒤 한 번 더 내린다
  const toEnd = useCallback(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, []);
  useEffect(toEnd, [toEnd, roomId, messages.length, room?.speaking, draftOf?.campaign?.status, draftOf?.edits?.length]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(roomErrorText(e));
      if (e instanceof RoomModeChanged) recheck();
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  }

  /** 확정하면 완성 이미지를 업로드 준비로 바로 옮긴다. 옮기다 실패해도 확정은 남고 카드의 버튼으로 다시 할 수 있다 */
  const finish = async (roomId: string, p: Production) => {
    await confirmDraft(roomId, p.round);
    await preparePostFromRoom({ id: roomId, round: p.round }, p.campaign!)
      .catch((e: unknown) => { throw new Error(`확정했습니다. 다만 업로드 준비로 옮기지 못했습니다(${e instanceof Error ? e.message : String(e)}). "업로드 준비 열기"를 눌러 주세요.`); });
  };

  const send = () => {
    const body = draft.trim();
    if (!body || busy) return;
    if (room && revising) {
      void act(async () => {
        if (canConfirm(draftOf) && isConfirm(body)) {
          if (!canApprove) throw new Error('최종 확정은 관리자만 할 수 있습니다. 고칠 점이 있으면 적어 주세요.');
          await finish(room.id, draftOf!);
        } else await reviseDraft(room.id, room.round, body);
        setDraft('');
        setTarget(null);
      });
      return;
    }
    if (!modeKnown) return;
    // 결론에 "오케이"라고 답하면 다시 회의하지 않고 그 결론으로 제작한다
    const waiting = room?.status === 'idle' && made && !made.some((p) => p.round === room.round && p.status === 'started')
      && messages.some((m) => m.round === room.round && m.kind === 'conclusion' && !m.is_mock);
    if (room && waiting && isOkay(body)) {
      void act(async () => {
        await produceFromRoom(room.id, room.round);
        setDraft('');
      });
      return;
    }
    void act(async () => {
      const id = await sendToRoom(body, mode === 'live', roomId);
      setDraft('');
      setTarget(null);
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
          <p className="muted">한 번 말하면 GPT, Gemini, Claude가 차례로 의견을 내고 GPT가 결론을 정리합니다. 회의 중에도 끼어들 수 있습니다.</p>
        </div>
        <Link className="btn" to="/collaboration">작업 기록</Link>
      </div>
      <RoomModeNote mode={mode} onRecheck={recheck} />
      {!error && startError && room?.status === 'queued' && <div className="alert alert-error" role="alert">{startError}</div>}
      {(loadError || error) && <div className="alert alert-error" role="alert">{loadError ?? error}</div>}

      <div className="room">
        <section className="room-chat" aria-label="대화">
          <header className="room-head">
            <div>
              <b>{room?.title ?? '새 대화방'}</b>
              <div className="muted small" role="status">
                {room ? (live && room.speaking ? `${WHO[room.speaking].name}가 정리 중…` : STATUS[room.status]) : 'GPT · Gemini · Claude'}
              </div>
            </div>
            <div className="row-gap room-actions">
              {room && canTalk && isStuck(room, checkedAt) && <button className="btn" disabled={busy} onClick={() => void act(() => runRoom(room.id))}>이어하기</button>}
              {room && canTalk && live && <button className="btn" disabled={busy} onClick={() => void act(() => stopRoom(room.id))}>회의 중지</button>}
            </div>
          </header>

          {room?.is_live && canTalk && isStuck(room, checkedAt) && (
            <p className="room-note small room-resume" role="note"><b>실제 AI 회의</b>입니다. 이어하기를 누르면 대화가 외부 AI로 전송되고 남은 발언마다 비용이 발생합니다.</p>
          )}

          <div className="room-log" ref={logRef}>
            {!roomId && <p className="muted">무엇을 할지 한 줄로 적어 주세요. 예: 1월 임플란트 상담 안내 카드뉴스 방향을 정해줘</p>}
            {roomId && rooms && !room && <p className="muted">대화방을 찾을 수 없습니다.</p>}
            {messages.map((m) => (
              <div key={`${m.round}-${m.turn}`} className={`bubble-row ${m.speaker === 'owner' ? 'mine' : ''}`}>
                {m.speaker !== 'owner' && <AiLogo ai={m.speaker} />}
                <div>
                  {m.speaker !== 'owner' && (
                    <div className="bubble-head">
                      <b>{WHO[m.speaker].name}</b> <span className="muted small">{m.kind === 'conclusion' ? '결론' : WHO[m.speaker].role}</span>
                      {m.is_mock && <Badge tone="offline">모의</Badge>}
                    </div>
                  )}
                  <div className={m.kind === 'conclusion' ? 'bubble-final' : undefined}><div className="bubble pre-wrap">{m.body}</div></div>
                  {made && room && m.kind === 'conclusion' && !m.is_mock && (
                    <RoomProductionCard made={made.find((p) => p.round === m.round) ?? null} latest={m.round === room.round} canStart={canTalk} canApprove={canApprove} busy={busy}
                      onShown={toEnd} onConfirm={(p) => void act(() => finish(room.id, p))}
                      onPrepare={(p) => void act(async () => { await preparePostFromRoom({ id: room.id, round: p.round }, p.campaign!); navigate('/publishing'); })}
                      onStart={() => void act(() => produceFromRoom(room.id, m.round))} />
                  )}
                  {works?.filter((w) => m.kind === 'conclusion' && w.round === m.round).map((w) => <RoomWorkCard key={w.type} work={w} />)}
                  {works && canTalk && room?.status === 'idle' && m.kind === 'conclusion' && !m.is_mock && m.round === room.round && (
                    <RoomWorkStart key={`${room.id}-${works.length}`} busy={busy} taken={works.filter((w) => w.round === m.round).map((w) => w.type)}
                      onStart={(x) => void act(() => startRoomWorks(room.id, m.round, x))} />
                  )}
                  <div className="muted small bubble-time">{fmtDateTime(m.created_at)}</div>
                </div>
              </div>
            ))}
            {live && room?.speaking && (
              <div className="bubble-row"><AiLogo ai={room.speaking} /><div className="bubble" aria-hidden="true">···</div></div>
            )}
            {room?.status === 'failed' && (
              <p className="small error-cell">
                {room.speaking && `${WHO[room.speaking].name} 차례에서 `}회의가 멈췄습니다. {STOPPED[room.error_code ?? ''] ?? (room.error_code?.startsWith('PROVIDER_REJECTED') ? `AI 회사 서버가 요청을 거절했습니다(${room.error_code}).` : `AI가 답하지 못했습니다(${room.error_code}).`)} 이어하기를 누르면 이 차례부터 계속합니다.
              </p>
            )}
          </div>

          {canTalk ? (
            <>
            {revisable && (
              <div className="room-target" role="group" aria-label="무엇에 대한 말인지">
                <button type="button" aria-pressed={revising} onClick={() => setTarget('draft')}>초안 고치기</button>
                <button type="button" aria-pressed={!revising} onClick={() => setTarget('meeting')}>새로 회의하기</button>
              </div>
            )}
            <form className="room-form" onSubmit={(e) => { e.preventDefault(); send(); }}>
              <textarea aria-label="할 말" rows={2} maxLength={revising ? 500 : 2000} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey}
                placeholder={revising ? '고칠 점을 적어 주세요. 예: 배경을 금빛 엽서 느낌으로 바꿔줘' : live ? '끼어들어 의견을 보태면 그 의견을 넣어 다시 회의합니다' : roomId ? '의견을 보태거나 새로 지시하세요. 환자 정보는 적지 마십시오.' : '안건을 적어 주세요. 환자 정보는 적지 마십시오.'} />
              <button className="btn btn-primary" disabled={busy || (!modeKnown && !revising) || !draft.trim()}>{revising ? '수정 요청' : roomId ? '보내기' : '회의 시작'}</button>
            </form>
            </>
          ) : <p className="muted small room-form">편집자 이상만 말할 수 있습니다.</p>}
        </section>

        <aside className="room-side">
          <h2>참여자</h2>
          <ul className="room-people">
            {AIS.map((s) => <li key={s}><AiLogo ai={s} /><div><b>{WHO[s].name}</b><div className="muted small">{WHO[s].role}</div></div></li>)}
          </ul>
          <h2>지난 회의</h2>
          <button className="btn" disabled={!roomId} onClick={() => { setError(null); setTarget(null); setParams({}); }}>+ 새 대화방</button>
          <div className="room-list">
            {rooms?.length === 0 && <p className="muted small">아직 대화방이 없습니다.</p>}
            {rooms?.map((r) => (
              <button key={r.id} className="room-item" aria-current={r.id === roomId} onClick={() => { setError(null); setTarget(null); setParams({ id: r.id }); }}>
                <b>{r.title}</b>
                <span className="muted small">{STATUS[r.status]} · {fmtDateTime(r.updated_at)}</span>
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
