import type { MediaReview } from '../../services/mediaReviewService';
import type { Tone } from './postView';

export const CHECK_NAME: Record<string, string> = { picture: '화면', text: '글자·자막', sound: '소리', match: '글과 내용 일치', patient: '환자 정보', medical_ad: '의료광고 표현' };

export function reviewState(r: Pick<MediaReview, 'status' | 'verdict' | 'current' | 'stalled'> | null): { tone: Tone; label: string } {
  if (!r) return { tone: 'offline', label: '미검수' };
  if (r.stalled) return { tone: 'warning', label: '미검수 · 도중에 멈춤' };
  if (r.status === 'queued' || r.status === 'running') return { tone: 'warning', label: '검수 중' };
  if (r.status === 'failed') return { tone: 'warning', label: '미검수 · 검수하지 못함' };
  if (!r.current) return { tone: 'offline', label: '미검수 · 검수 뒤 내용이 바뀜' };
  if (r.verdict === 'human') return { tone: 'critical', label: '직접 판단 필요' };
  return r.verdict === 'pass' ? { tone: 'good', label: 'AI가 찾은 문제 없음' } : { tone: 'warning', label: '고칠 점 있음' };
}

/** 문제가 있는 위치. 영상은 초, 이미지는 순번 */
export function where(kind: 'image' | 'video', at: number | null): string {
  if (at == null) return '';
  return kind === 'image' ? ` ${at}번째` : ` ${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, '0')}`;
}

const ERROR: Record<string, string> = {
  NOT_CONFIRMED: '확정이 풀려 파일을 보내지 않았습니다.', PERSONAL_DATA: '글에 전화번호 같은 개인정보가 있어 보내지 않았습니다.', TOO_LARGE: '파일이 커서 검수할 수 없습니다(모두 합쳐 약 14MB까지).',
  STALLED: '도중에 멈췄습니다.', CHANGED: '검수를 시작하기 전에 확정이나 내용이 바뀌어 보내지 않았습니다.', START_FAILED: '시작하지 못했습니다.', FILE_NOT_LOADED: '저장된 파일을 읽지 못했습니다.', FILE_MISMATCH: '저장된 파일이 확인한 파일과 다릅니다. 파일을 빼고 다시 넣어 주세요.',
  NOT_OPENED: 'AI 가 파일을 실제로 열었다는 근거가 없어 검수로 인정하지 않았습니다.', SOUND_NOT_HEARD: 'AI 가 소리를 들었다는 근거가 없어 검수로 인정하지 않았습니다.', BAD_ANSWER: 'AI 의 답이 빠짐없이 확인한 내용이 아니어서 검수로 인정하지 않았습니다.',
  SWITCH_OFF: '설정의 "품질 검수"가 꺼져 있습니다.', EMERGENCY_STOP: '비상 정지 중입니다.', KEY_MISSING: '서버에 Gemini 연결 설정이 없습니다.', MODEL_NOT_CONFIGURED: 'Gemini 모델이나 가격이 설정되지 않았습니다.',
  BUDGET_NOT_CONFIGURED: '비용 한도가 설정되지 않았습니다.', PER_CALL_LIMIT: '파일이 길어 1회 비용 한도를 넘습니다.', DAILY_LIMIT: '오늘 비용 한도를 다 썼습니다.', MONTHLY_LIMIT: '이번 달 비용 한도를 다 썼습니다.', PLATFORM_MONTHLY_LIMIT: '이번 달 Gemini 비용 한도를 다 썼습니다.', TASK_LIMIT: '작업 비용 한도를 넘습니다.',
  BILLING_UNCERTAIN: '비용이 확정되지 않아 검수로 인정하지 않았습니다.',
};
export const reviewError = (code: string | null) => ERROR[code ?? ''] ?? `Gemini 가 답하지 못했습니다 (${code})`;
