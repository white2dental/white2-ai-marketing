/**
 * 게시용 패키지(수동 업로드용): 승인된 현 버전 이미지(발행 준비의 순서) + 게시 문구·해시태그·채널 정보.
 * 외부로 아무것도 보내지 않는다. 실제 게시는 사람이 각 채널 앱에서 직접 한다(자동 게시 미연동).
 * 최종본 판정은 실패 시 닫힘: 하나라도 확인되지 않으면 "내부 초안"(이미지에 검수용 초안 표시 포함).
 */
import { CHANNEL_LABELS } from './formats';
import type { PublishPlan, StudioDetail } from './types';

export interface PackageGate {
  final: boolean;
  reasons: string[];
}

/** 최종본(외부 게시용) 판정: 승인 단계 · 발행 가능 판정 통과 · 유효한 승인 매니페스트 · 잠긴 현 버전 · 모의 자산 없음 */
export function packageGate(d: StudioDetail): PackageGate {
  const reasons: string[] = [];
  const vid = d.content.current_version_id;
  const v = d.versions.find((x) => x.id === vid) ?? null;
  const m = (d.manifests ?? []).find((x) => x.version_id === vid) ?? null;
  if (d.brief.stage !== 'approved') reasons.push('승인 단계 아님');
  if (!d.publish_check?.ok) reasons.push('발행 가능 판정 미통과');
  if (!m || m.revoked_at) reasons.push('유효한 승인 매니페스트 없음');
  if (!v) reasons.push('현재 버전 없음');
  else {
    if (!v.locked_at) reasons.push('현재 버전 미잠금');
    if (v.has_mock) reasons.push('모의 자산 포함');
  }
  return { final: reasons.length === 0, reasons };
}

/** 발행 준비의 이미지 순서(1부터) → 페이지 인덱스(0부터). 1..n 순열이 아니면 기본 순서 */
export function orderedPages(order: number[], n: number): number[] {
  const identity = Array.from({ length: n }, (_, i) => i);
  if (order.length !== n) return identity;
  const seen = new Set(order);
  if (seen.size !== n || order.some((p) => !Number.isInteger(p) || p < 1 || p > n)) return identity;
  return order.map((p) => p - 1);
}

export const normalizeTag = (t: string) => (t.startsWith('#') ? t : `#${t}`);

/** 채널 앱에 그대로 붙여 넣을 게시 텍스트: 문구 → 행동 유도 → 링크 → 해시태그 */
export function postText(p: Pick<PublishPlan, 'caption' | 'cta' | 'link_url' | 'hashtags'>): string {
  const blocks = [p.caption.trim(), [p.cta?.trim(), p.link_url?.trim()].filter(Boolean).join('\n'), p.hashtags.map(normalizeTag).join(' ')];
  return blocks.filter(Boolean).join('\n\n');
}

/** 이미지 파일명: 게시 순서 번호가 앞에 와서 폴더에서 정렬하면 업로드 순서와 같다 */
export function packageFileName(base: string, position: number, pageIndex: number, final: boolean, ext = 'png'): string {
  return `${base}_${String(position + 1).padStart(2, '0')}_p${pageIndex + 1}${final ? '' : '_draft'}.${ext}`;
}

/** 패키지 안내 텍스트(파일로 함께 내려받음) */
export function packageNote(d: StudioDetail, p: PublishPlan, gate: PackageGate, files: string[]): string {
  const v = d.versions.find((x) => x.id === d.content.current_version_id);
  const m = (d.manifests ?? []).find((x) => x.version_id === d.content.current_version_id);
  const head = gate.final
    ? '[최종본] 승인된 현 버전 — 수동 게시용(자동 게시 미연동)'
    : `[내부 초안 — 외부 게시 금지] 사유: ${gate.reasons.join(', ')}`;
  return [
    head,
    `제목: ${d.content.title}`,
    `버전: v${v?.version_no ?? '?'} · 승인 매니페스트: ${m ? m.manifest_sha256 : '없음'}`,
    `채널: ${CHANNEL_LABELS[p.channel]} · 계정(표시용): ${p.account_ref ?? '-'}`,
    `발행 예정: ${p.scheduled_at ?? '-'} · 발행 준비 스냅샷: ${p.snapshot_sha256}`,
    '',
    '이미지 업로드 순서:',
    ...files.map((f, i) => `${i + 1}. ${f}`),
    '',
    '--- 게시 텍스트 ---',
    postText(p),
    '',
  ].join('\n');
}
