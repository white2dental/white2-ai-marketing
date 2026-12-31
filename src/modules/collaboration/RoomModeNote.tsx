import type { RoomMode } from './useRoomMode';

export function RoomModeNote({ mode, onRecheck }: { mode: RoomMode; onRecheck: () => void }) {
  return (
    <p className="room-note" role="status">
      {mode === 'live' && <><b>실제 AI 회의</b> 적은 내용이 OpenAI, Google, Anthropic으로 전송되고 발언마다(최대 4번) 비용이 발생합니다. 제작을 맡기면 제작·검수 비용이 따로 듭니다. 정한 한도에 닿으면 멈춥니다.</>}
      {mode === 'mock' && <><b>모의 회의</b> 실제 AI는 <b>미연동</b>입니다. 답은 시험 문장이며 비용이 없습니다.</>}
      {mode === 'loading' && '실제 회의인지 모의 회의인지 확인하는 중…'}
      {mode === 'error' && <>실제 회의인지 모의 회의인지 확인하지 못해 보낼 수 없습니다. <button type="button" className="btn btn-sm" onClick={onRecheck}>다시 확인</button></>}
    </p>
  );
}
