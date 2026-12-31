/**
 * DB 에 두는 YouTube 비밀(업로드 토큰·세션 주소)의 암호화 — AES-256-GCM, `v1.<iv>.<암호문>.<태그>`.
 * 키는 OAuth 클라이언트 비밀에서 따로 파생한다(쿠키 키와 다름). 비밀을 교체하면 저장된 값은 열리지 않아 다시 동의해야 한다.
 * aad 로 용도·대상을 묶어 다른 칸에 옮겨 넣은 값은 열리지 않는다.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const key = (secret: string) => Buffer.from(hkdfSync('sha256', secret, '', 'w2-youtube-store-v1', 32));

export function sealSecret(text: string, aad: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(secret), iv).setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return ['v1', ...[iv, data, c.getAuthTag()].map((b) => b.toString('base64url'))].join('.');
}

export function openSecret(value: string, aad: string, secret: string): string | null {
  try {
    const [v, iv, data, tag, ...rest] = value.split('.');
    if (v !== 'v1' || rest.length) return null;
    const d = createDecipheriv('aes-256-gcm', key(secret), Buffer.from(iv, 'base64url'), { authTagLength: 16 });
    d.setAAD(Buffer.from(aad)).setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
