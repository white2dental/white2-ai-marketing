/**
 * OAuth state 저장소 주입 지점 — 시작·콜백 함수가 모두 여기서만 저장소를 받는다.
 * 계약(별도 승인 후속 작업의 구현이 지켜야 함):
 *  - 두 함수와 모든 서버 인스턴스가 같은 저장소를 본다(함수 메모리로는 만족할 수 없다).
 *  - consume 은 원자적이다. 발급된 해시마다 전체에서 한 번만 true, 없음·사용됨·만료는 false.
 *  - 받는 값은 state 의 SHA-256 뿐이다. 오류는 예외로 알리고, 호출부는 거부로 처리한다.
 */
export interface StateStore {
  issue(stateHash: string): Promise<void>;
  consume(stateHash: string): Promise<boolean>;
}

/** 운영 저장소는 아직 연결되지 않았다(미연동). null 이면 시작·콜백 모두 STATE_STORE_NOT_CONFIGURED 로 거부된다. */
export function stateStore(): StateStore | null {
  return null;
}
