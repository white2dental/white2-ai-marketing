import { useCallback, useEffect, useState } from 'react';
import { assetBlobUrl, ingestTestPng, studioIsTest } from '../../services/studioService';
import { useAsyncData } from '../collaboration/useAsyncData';

/** 비공개 미리보기. 재시도는 URL 재조회만 한다 */
function IngestPreview({ path }: { path: string }) {
  const { data: url, error, loading, reload } = useAsyncData(useCallback(() => assetBlobUrl(path), [path]));
  const [broken, setBroken] = useState('');
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  if (!loading && !error && url && url !== broken) return <img src={url} alt="적재된 합성 PNG" width={64} onError={() => setBroken(url)} />;
  return (
    <div>
      {loading ? '미리보기 불러오는 중…' : error ? '미리보기 주소 조회 실패' : '이미지 표시 실패'}
      <button className="btn btn-sm" onClick={reload}>미리보기 다시 시도</button>
    </div>
  );
}

const IDLE = { busy: false, path: '', error: '' };
/** 역할·단계는 자산 패널이 거른다 */
export function IngestTestPanel({ contentId, onChanged }: { contentId: string; onChanged: () => void }) {
  const marker = useAsyncData(useCallback(() => studioIsTest(contentId), [contentId]));
  const [state, setState] = useState(IDLE);
  const run = async () => {
    setState({ ...IDLE, busy: true });
    try {
      setState({ ...IDLE, path: await ingestTestPng(contentId) });
      onChanged();
    } catch (e) {
      setState({ ...IDLE, error: (e as Error).message });
    }
  };

  const error = state.error || marker.error?.message;
  return (
    <>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {marker.data === true && <button className="btn" disabled={state.busy} onClick={run}>합성 PNG 적재</button>}
      {state.path && <div role="status">서버 검증·재조회 확인 <IngestPreview path={state.path} /></div>}
    </>
  );
}
