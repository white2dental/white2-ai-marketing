/**
 * OAuth state 저장소 주입 지점 — 시작·콜백 함수가 모두 여기서만 저장소를 받는다.
 * 계약:
 *  - 두 함수와 모든 서버 인스턴스가 같은 저장소를 본다(함수 메모리로는 만족할 수 없다).
 *  - consume 은 원자적이다. 발급된 해시마다 전체에서 한 번만 true, 없음·사용됨·만료는 false.
 *  - 받는 값은 state 의 SHA-256 뿐이다. 오류는 예외로 알리고, 호출부는 거부로 처리한다.
 */
import { serviceRpc } from '../worker/server.ts';

export interface StateStore {
  issue(stateHash: string): Promise<void>;
  consume(stateHash: string): Promise<boolean>;
}

const TIMEOUT_MS = 5000;

/** 운영 DB(svc_youtube_oauth_state_*). 서버 설정이 없으면 null, 마이그레이션 미적용이면 호출이 예외가 되어 어느 쪽이든 거부된다. */
export function stateStore(): StateStore | null {
  const rpc = serviceRpc(fetch);
  if (!rpc) return null;
  return {
    async issue(stateHash) {
      if ((await rpc.call<unknown>('svc_youtube_oauth_state_issue', { p_hash: stateHash }, { timeoutMs: TIMEOUT_MS })) !== true) throw new Error('state issue failed');
    },
    async consume(stateHash) {
      return (await rpc.call<unknown>('svc_youtube_oauth_state_consume', { p_hash: stateHash }, { timeoutMs: TIMEOUT_MS })) === true;
    },
  };
}
