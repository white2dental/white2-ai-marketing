/**
 * 비공개 업로드 저장소 주입 지점 — 업로드 토큰(암호문)과 업로드 원장. DB 함수 svc_youtube_* (service_role 전용).
 * 토큰·세션 주소는 여기에 오기 전에 암호화돼 있다. 오류·마이그레이션 미적용은 예외로 알리고 호출부는 진행하지 않는다.
 */
import { serviceRpc } from '../worker/server.ts';

export interface Actor { userId: string; sessionId: string }
export type FinalStatus = 'not_sent' | 'uncertain' | 'uploaded_private';
export interface Outcome { status: FinalStatus; code: string; video_id: string | null }
/** 재조회 결과에는 not_sent 가 없다(세션을 저장한 뒤에는 재업로드를 허용하지 않는다) */
export interface RecheckOutcome extends Outcome { status: 'uncertain' | 'uploaded_private' }
export interface UploadRow extends Omit<Outcome, 'status'> {
  id: string; status: FinalStatus | 'starting' | 'sending'; created_at: string; updated_at: string; can_recheck: boolean;
}
/** grant 는 유효한 토큰, grant_stored 는 만료분까지 포함해 암호문이 남아 있는지 */
export interface UploadStatus { grant: { expires_at: string } | null; grant_stored: boolean; uploads: UploadRow[] }
type Reply<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface UploadStore {
  status(): Promise<UploadStatus>;
  saveGrant(actor: Actor, channelId: string, tokenEnc: string, expiresIn: number): Promise<Reply<object>>;
  /** 남은 유효시간이 minSeconds 이상인 토큰 암호문. 없으면 null */
  grant(minSeconds: number): Promise<string | null>;
  deleteGrant(actor: Actor): Promise<Reply<object>>;
  /** 같은 자산이 진행 중·불확실·완료면 DUPLICATE */
  begin(actor: Actor, sha256: string, bytes: number): Promise<Reply<{ id: string }>>;
  /** 파일을 보내기 전에 세션 주소 암호문을 남긴다. true 가 아니면 보내면 안 된다 */
  saveSession(id: string, sessionEnc: string): Promise<boolean>;
  /** 실제로 기록된 상태. 기록하지 못했으면 null */
  finish(id: string, o: Outcome): Promise<FinalStatus | null>;
  recheck(actor: Actor, id: string): Promise<Reply<{ session_enc: string; bytes: number; video_id: string | null }>>;
  /** 재조회 결과 반영. 실제로 기록된 상태를 돌려준다 */
  resolve(actor: Actor, id: string, o: RecheckOutcome): Promise<Reply<RecheckOutcome>>;
}

const TIMEOUT_MS = 5000;

export function uploadStore(): UploadStore | null {
  const rpc = serviceRpc(fetch);
  if (!rpc) return null;
  const call = <T>(fn: string, args: Record<string, unknown>) => rpc.call<T>(`svc_youtube_${fn}`, args, { timeoutMs: TIMEOUT_MS });
  const who = (a: Actor) => ({ p_user: a.userId, p_session: a.sessionId });
  const outcome = (o: Outcome) => ({ p_status: o.status, p_code: o.code, p_video_id: o.video_id });
  return {
    status: () => call('upload_status', {}),
    saveGrant: (a, channelId, tokenEnc, expiresIn) => call('grant_save', { ...who(a), p_channel: channelId, p_token_enc: tokenEnc, p_expires_in: expiresIn }),
    grant: (minSeconds) => call('grant_get', { p_min_seconds: minSeconds }),
    deleteGrant: (a) => call('grant_delete', who(a)),
    begin: (a, sha256, bytes) => call('upload_begin', { ...who(a), p_sha256: sha256, p_bytes: bytes }),
    saveSession: async (id, sessionEnc) => (await call('upload_session', { p_id: id, p_session_enc: sessionEnc })) === true,
    finish: (id, o) => call('upload_finish', { p_id: id, ...outcome(o) }),
    recheck: (a, id) => call('upload_recheck', { ...who(a), p_id: id }),
    resolve: (a, id, o) => call('upload_resolve', { ...who(a), p_id: id, ...outcome(o) }),
  };
}
