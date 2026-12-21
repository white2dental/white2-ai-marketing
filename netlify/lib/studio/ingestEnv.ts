/** 적재 의존성 조립(환경변수는 여기서만). 서비스 키는 verify 클로저 안에만. 호출자는 먼저 editor 이상 확인 */
import { serviceRpc, supabaseUrl } from '../worker/server.ts';
import type { IngestDeps } from './assetIngest.ts';
import { verifyAsset } from './assetVerify.ts';

export function ingestDepsFromEnv(userToken: string, userId: string): IngestDeps | null {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const rpc = serviceRpc();
  if (!url || !anon || !key || !rpc || !userToken) return null;
  return {
    fetchFn: fetch,
    supabaseUrl: url,
    anonKey: anon,
    userToken,
    verify: (assetId) => verifyAsset({ rpc, fetchFn: fetch, supabaseUrl: url, serviceKey: key }, assetId, userId),
  };
}
