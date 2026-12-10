/**
 * 서버 전용 이미지 공급사 adapter 등록부 (Phase 3-A: 설계·차단만, 실제 호출 없음)
 *
 * 실제 호출을 열기 전 필요한 것 (docs/CONTENT_STUDIO.md 6절)
 *   1. 이미지 단가 기반 예산 예약: 기존 budget_reservations 는 토큰(max_input/output_tokens) 기준이라 이미지 장당·해상도·품질
 *      과금을 표현할 수 없다 → 별도 예약 표·정산·불확실 과금 처리·재호출 방지 설계 + 검수 후 새 마이그레이션.
 *   2. 공급사 공식 단가·약관(의료광고·데이터 학습 여부) 확인, 관리자 승인, 신규 키(서버 환경변수) 등록.
 * 그 전까지 모든 실제 공급사는 키를 읽거나 네트워크를 쓰기 전에 IMAGE_COST_GUARD_NOT_IMPLEMENTED 로 거부한다.
 */
import {
  assertExternalTransferAllowed,
  ImageProviderError,
  mockImageProvider,
  type ImageCapabilities,
  type ImageProvider,
} from '../../../src/lib/studio/imageAdapter.ts';

export const IMAGE_COST_GUARD_IMPLEMENTED = false as const;

const blocked = (id: string, label: string, capabilities: ImageCapabilities, notes: string): ImageProvider & { notes: string } => ({
  id,
  label,
  live: true,
  capabilities,
  notes,
  estimate: () => ({ perImageUsd: null, basis: '공식 단가 미확인', verified: false }),
  async generate(req) {
    // 순서 중요: 비용 가드 → 전송 차단. 어떤 경우에도 키를 읽거나 네트워크를 쓰지 않는다
    if (!IMAGE_COST_GUARD_IMPLEMENTED) {
      throw new ImageProviderError('IMAGE_COST_GUARD_NOT_IMPLEMENTED', '이미지 비용 가드가 구현되지 않아 실제 호출을 차단합니다 (Phase 3-A)');
    }
    assertExternalTransferAllowed(req.references);
    throw new ImageProviderError('NOT_IMPLEMENTED', `${id} 호출은 구현되지 않았습니다`);
  },
});

export const LIVE_PROVIDERS: Array<ImageProvider & { notes: string }> = [
  blocked('openai_image', 'OpenAI 이미지 API', { generate: true, edit: true, mask: true, referenceImages: true, nativeRatios: ['1:1'], textRendering: 'strong' },
    '생성·마스크 편집·참조 이미지. 토큰 과금(해상도·품질별) → 장당 추정 별도 검증 필요'),
  blocked('google_gemini_image', 'Google Gemini 이미지', { generate: true, edit: true, mask: false, referenceImages: true, nativeRatios: ['1:1', '9:16', '4:3'], textRendering: 'strong' },
    '프롬프트 편집·참조 이미지, SynthID 워터마크. 무료 등급은 데이터 활용 가능성 → 유료 등급만 검토'),
  blocked('stability', 'Stability AI', { generate: true, edit: true, mask: true, referenceImages: false, nativeRatios: [], textRendering: 'weak' },
    '크레딧 과금, Inpaint. 자체 호스팅 시 라이선스 조건 확인 필요'),
  blocked('adobe_firefly', 'Adobe Firefly Services', { generate: true, edit: true, mask: true, referenceImages: true, nativeRatios: [], textRendering: 'weak' },
    '기업 계약 필요, IP 보증은 별도 계약 조건'),
];

export function providerById(id: string): ImageProvider | null {
  if (id === 'mock') return mockImageProvider;
  return LIVE_PROVIDERS.find((p) => p.id === id) ?? null;
}
