/**
 * 서버 전용 이미지 공급사 adapter 등록부 (실제 호출 없음)
 *
 * 이미지 비용 가드: DB 20261215000100_image_cost_guard.sql + 실행 순서 imageCostGuard.ts (docs/CONTENT_STUDIO.md 7절).
 * 실제 공급사는 미연동: 공식 단가·약관 확인, 관리자 승인, 신규 키(서버 환경변수) 등록 전까지
 * 키를 읽거나 네트워크를 쓰기 전에 PROVIDER_NOT_CONNECTED 로 거부한다(비용 가드는 NOT_SENT 로 해제). 가격을 적지 않는다.
 */
import { ImageProviderError, mockImageProvider, type ImageCapabilities, type ImageProvider } from '../../../src/lib/studio/imageAdapter.ts';
import { ImageCallError, type GuardedImageProvider } from './imageCostGuard.ts';

export const IMAGE_COST_GUARD_IMPLEMENTED = true as const;
export const IMAGE_PROVIDER_CONNECTED = false as const;

const blocked = (id: string, label: string, capabilities: ImageCapabilities, notes: string): ImageProvider & { notes: string; guarded: GuardedImageProvider } => ({
  id,
  label,
  live: true,
  capabilities,
  notes,
  estimate: () => ({ perImageUsd: null, basis: '공식 단가 미확인', verified: false }),
  async generate() {
    throw new ImageProviderError('PROVIDER_NOT_CONNECTED', `${label} 미연동 (공급사 연동은 별도 승인)`);
  },
  guarded: { id, generate: async () => { throw new ImageCallError('PROVIDER_NOT_CONNECTED', 'not_sent'); } },
});

export const LIVE_PROVIDERS = [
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

export const guardedProviderById = (id: string) => LIVE_PROVIDERS.find((p) => p.id === id)?.guarded ?? null;
