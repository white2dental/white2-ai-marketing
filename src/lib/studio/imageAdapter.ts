/**
 * 이미지 제작 엔진 공급사 adapter (특정 GPT/Claude·특정 이미지 회사에 종속되지 않게)
 *
 * Phase 3-A 구현 범위
 *   - 인터페이스 + 외부 전송 차단 규칙 + 배경 프롬프트 규칙 + 모의(mock) 공급사
 *   - 실제 공급사(서버 전용 netlify/lib/studio/imageProviders.ts)는 아직 연결되지 않아 네트워크 호출 전에
 *     PROVIDER_NOT_CONNECTED 로 거부한다(키를 읽지도 않음). 연결 시에는 이미지 비용 가드(imageCostGuard.ts) 순서를 거친다.
 * 원칙
 *   - AI 는 글자 없는 배경·분위기 이미지만. 한글 문구·가격·조건은 레이아웃 엔진이 텍스트로 합성한다.
 *   - 원본 로고·의료진 얼굴·임상 사진·최종 artwork·환자 식별 가능 자산은 외부 공급사로 보내지 않는다.
 */
import type { AssetRole, Ratio, Sensitivity } from './types';

export interface ImageCapabilities {
  generate: boolean;
  edit: boolean;
  mask: boolean;
  referenceImages: boolean;
  /** 공급사가 그대로 지원하는 비율. 없으면 가까운 비율로 생성 후 레이아웃에서 잘라 쓴다 */
  nativeRatios: Ratio[];
  textRendering: 'none' | 'weak' | 'strong';
}

export interface AssetRef {
  id: string;
  role: AssetRole | null;
  sensitivity: Sensitivity;
  locked: boolean;
  isMock: boolean;
}

export interface ImageRequest {
  purpose: 'background' | 'variation';
  prompt: string;
  ratio: Ratio;
  width: number;
  height: number;
  references?: AssetRef[];
  seed?: number;
}

export interface ImageCostEstimate {
  /** 이미지 1장 기준. 토큰 과금 공급사는 해상도·품질별 추정이 필요 → 별도 검증 전 null */
  perImageUsd: number | null;
  basis: string;
  verified: boolean;
}

export interface ImageResult {
  provider: string;
  isMock: boolean;
  /** 모의: 파일 없음(렌더러가 무늬로 표시). 실제: 서버가 저장소에 저장한 경로 */
  storagePath: string | null;
  meta: Record<string, unknown>;
}

export interface ImageProvider {
  id: string;
  label: string;
  live: boolean;
  capabilities: ImageCapabilities;
  estimate(req: ImageRequest): ImageCostEstimate;
  generate(req: ImageRequest): Promise<ImageResult>;
}

export class ImageProviderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** 외부 공급사로 보낼 수 없는 자산 역할(원본 변형 금지·초상권·의료 정보) */
export const NEVER_SEND_ROLES: AssetRole[] = ['logo', 'doctor_photo', 'clinical_photo', 'final_artwork'];

export function assertExternalTransferAllowed(refs: AssetRef[] | undefined): void {
  for (const r of refs ?? []) {
    if (r.sensitivity !== 'none') {
      throw new ImageProviderError('SENSITIVE_ASSET', `민감 자산(${r.sensitivity})은 외부 공급사로 보낼 수 없습니다 (별도 권한·동의·보안 검토 전 차단)`);
    }
    if (r.role && NEVER_SEND_ROLES.includes(r.role)) {
      throw new ImageProviderError('LOCKED_ORIGINAL', `원본 자산(${r.role})은 외부 공급사로 보내 변형할 수 없습니다`);
    }
    if (r.locked) throw new ImageProviderError('LOCKED_ORIGINAL', '잠금 지정 자산은 외부 공급사로 보낼 수 없습니다');
    if (r.isMock) throw new ImageProviderError('MOCK_REFERENCE', '모의 결과물은 참조로 쓸 수 없습니다');
  }
}

/** 배경 프롬프트: 글자·사람 얼굴·치아 근접·전후 비교를 넣지 않는다(텍스트는 레이아웃 엔진, 임상 묘사 금지) */
export const BACKGROUND_GUARDRAILS = [
  'no text, no letters, no numbers, no watermark, no logo',
  'no human faces, no patients, no before/after comparison',
  'no close-up of teeth, gums or medical procedures',
  'clean editorial photography or soft abstract shapes, generous empty space for typography',
];

export function buildBackgroundPrompt(concept: string): string {
  const c = concept.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!c) throw new ImageProviderError('EMPTY_PROMPT', '배경 콘셉트를 입력하십시오');
  return `${c}. ${BACKGROUND_GUARDRAILS.join('. ')}.`;
}

/** 모의 공급사: 네트워크·비용 없음. 결과는 is_mock 자산으로만 기록되고 승인·발행 게이트에서 차단된다 */
export const mockImageProvider: ImageProvider = {
  id: 'mock',
  label: '모의(실제 생성 아님)',
  live: false,
  capabilities: { generate: true, edit: false, mask: false, referenceImages: false, nativeRatios: ['1:1', '2:1', '9:16', '10:7', '4:3', 'custom'], textRendering: 'none' },
  estimate: () => ({ perImageUsd: 0, basis: 'mock', verified: true }),
  async generate(req) {
    assertExternalTransferAllowed(req.references);
    const prompt = buildBackgroundPrompt(req.prompt);
    return { provider: 'mock', isMock: true, storagePath: null, meta: { prompt, seed: req.seed ?? 1, width: req.width, height: req.height } };
  },
};
