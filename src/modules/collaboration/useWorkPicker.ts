import { useEffect, useState } from 'react';
import { getWorkOptions, roomErrorText, WORK_REASON, type WorkAgent, type WorkOptions, type WorkRequest } from '../../services/roomService';
import { ROOM_WORK_TYPE_LABELS } from '../settings/settingSchema';
import type { RoomMode } from './useRoomMode';

/** 제작 실행 선택 상태. 기본은 회의만이고, 실제 회의가 아니게 되면 저절로 회의만으로 돌아간다 */
export function useWorkPicker(mode: RoomMode) {
  const [wanted, setOn] = useState(false);
  const [options, setOptions] = useState<WorkOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, WorkAgent | ''>>({});
  const on = wanted && mode === 'live';

  useEffect(() => {
    if (!on) return;
    let alive = true;
    setError(null);
    getWorkOptions().then(
      (o) => { if (alive) { setOptions(o); if (!o) setError('제작 실행 DB(20261231120000_ai_room_work.sql)가 아직 적용되지 않았습니다.'); } },
      (e: unknown) => { if (alive) { setOptions(null); setError(roomErrorText(e)); } },
    );
    return () => { alive = false; };
  }, [on]);

  const works: WorkRequest[] = Object.entries(picks).map(([type, agent]) => (agent ? { type, agent } : { type }));
  const blockers = works.flatMap(({ type, agent }) => {
    const code = agent ?? options?.types.find((t) => t.code === type)?.agent;
    const a = options?.agents.find((x) => x.code === code);
    return a?.blocker ? [`${ROOM_WORK_TYPE_LABELS[type]}: ${a.name} — ${WORK_REASON[a.blocker] ?? a.blocker}. 다른 AI를 고르세요.`] : [];
  });
  return {
    on, setOn, options, error, picks, blockers,
    toggle: (type: string) => setPicks((p) => { const { [type]: had, ...rest } = p; return had === undefined ? { ...p, [type]: '' } : rest; }),
    setAgent: (type: string, agent: WorkAgent | '') => setPicks((p) => ({ ...p, [type]: agent })),
    /** 보낼 작업. 회의만이면 null */
    works: on ? works : null,
    ready: !on || (!!options?.enabled && works.length > 0 && blockers.length === 0),
  };
}
export type WorkPicker = ReturnType<typeof useWorkPicker>;
