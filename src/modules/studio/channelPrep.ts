import type { BadgeTone } from '../../components/ui/badgeTone';
import { CHANNEL_LIMITS, CHANNEL_RATIOS, PUBLISH_CHANNELS } from '../../lib/studio/formats';
import { TEXT_FIELDS, type LayoutDoc, type PublishChannel, type StudioDetail } from '../../lib/studio/types';

/** 글자 수. Threads 기준에 맞춰 이모지(BMP 밖 문자)는 UTF-8 바이트 수(4)로 센다 */
export const textLength = (s: string) => [...s].reduce((n, c) => n + (c.codePointAt(0)! > 0xffff ? 4 : 1), 0);

/** 처음 보여 줄 채널: 최근 저장한 발행 준비 → 의뢰 채널 → 인스타그램 피드 */
export function defaultChannel(d: StudioDetail): PublishChannel {
  const saved = d.publish_plans?.find((p) => p.status === 'draft')?.channel;
  return saved ?? PUBLISH_CHANNELS.find((c) => c === d.brief.channel) ?? 'instagram_feed';
}

/** 채널별 준비 상태와 규격 경고(표시용). 내보내기 가능 여부는 게시용 패키지가 서버 상태로 다시 판정한다 */
export function channelStatus(d: StudioDetail, channel: PublishChannel, text = ''): { label: string; tone: BadgeTone; warnings: string[] } {
  const doc = d.versions.find((v) => v.id === d.content.current_version_id)?.body;
  const plan = d.publish_plans?.find((p) => p.status === 'draft' && p.channel === channel);
  const { images, text: max } = CHANNEL_LIMITS[channel];
  const warnings: string[] = [];
  if (doc && !CHANNEL_RATIOS[channel].some((r) => r === doc.format.ratio)) warnings.push(`권장 비율 아님(현재 ${doc.format.ratio === 'custom' ? '사용자 지정' : doc.format.ratio})`);
  if (doc && images && doc.pages.length > images) warnings.push(`이미지 ${doc.pages.length}장 — 한 게시물 ${images}장 초과`);
  if (max && textLength(text) > max) warnings.push(`게시글 ${textLength(text)}자 — ${max}자 초과`);
  if (!doc) return { label: '결과물 없음', tone: 'neutral', warnings };
  if (d.brief.stage !== 'approved') return { label: '초안(승인 전)', tone: 'warning', warnings };
  if (!d.publish_check?.ok) return { label: '발행 불가', tone: 'critical', warnings };
  return plan ? { label: '승인본 · 게시글 저장됨', tone: 'good', warnings } : { label: '승인본 · 게시글 저장 필요', tone: 'info', warnings };
}

export const DRAFT_COPY_HEAD = '[내부 초안 · 승인 전 게시 금지]';

/** 현재 버전 카드에 적힌 문구(페이지 순서대로) */
export function draftCopy(doc: LayoutDoc): string {
  const pages = doc.pages.map((p, i) => [`${i + 1}쪽`, ...TEXT_FIELDS.map((f) => p.texts[f]), ...(p.items ?? [])].filter(Boolean).join('\n'));
  return [DRAFT_COPY_HEAD, ...pages].join('\n\n');
}
