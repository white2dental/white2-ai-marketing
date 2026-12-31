import { useCallback, useEffect, useState } from 'react';
import { isRoomLive } from '../../services/roomService';

/** 다음에 하는 말이 실제 회의인지. 확인되기 전(loading·error)에는 보낼 수 없다 */
export type RoomMode = 'loading' | 'live' | 'mock' | 'error';

export function useRoomMode() {
  const [mode, setMode] = useState<RoomMode>('loading');
  const check = useCallback(() => isRoomLive().then((on) => setMode(on ? 'live' : 'mock'), () => setMode('error')), []);
  useEffect(() => { void check(); }, [check]);
  return { mode, recheck: () => { setMode('loading'); void check(); } };
}
