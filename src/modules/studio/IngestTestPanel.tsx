import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { assetBlobUrl, ingestTestPng, studioIsTest } from '../../services/studioService';
import { useAsyncData } from '../collaboration/useAsyncData';

const LOADING = { url: '', note: '미리보기 불러오는 중…' };
/** 재시도는 URL 재조회만, 안 쓰는 blob URL 은 해제 */
function IngestPreview({ path }: { path: string }) {
  const [{ url, note }, setView] = useState(LOADING);
  const [tick, setTick] = useState(0);
  useLayoutEffect(() => {
    let alive = true, made = '';
    assetBlobUrl(path).then((u) => {
      if (!alive) return URL.revokeObjectURL(u);
      setView({ url: made = u, note: '' });
    }, () => { if (alive) setView({ url: '', note: '미리보기 주소 조회 실패' }); });
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [path, tick]);
  if (url) return <img src={url} alt="적재된 합성 PNG" width={64} onError={() => setView({ url: '', note: '이미지 표시 실패' })} />;
  return <div>{note}<button className="btn btn-sm" onClick={() => { setView(LOADING); setTick(tick + 1); }}>미리보기 다시 시도</button></div>;
}

const IDLE = { busy: false, path: '', error: '' };
/** 역할·단계는 자산 패널이 거른다 */
export function IngestTestPanel({ contentId, onChanged }: { contentId: string; onChanged: () => void }) {
  const marker = useAsyncData(useCallback(() => studioIsTest(contentId), [contentId]));
  const [state, setState] = useState(IDLE);
  const gen = useRef(0);
  // 이탈 커밋에서 바로 늦은 결과 폐기
  useLayoutEffect(() => () => { gen.current += 1; }, [contentId]);
  const run = async () => {
    const mine = ++gen.current;
    setState({ ...IDLE, busy: true });
    try {
      const path = await ingestTestPng(contentId);
      if (mine !== gen.current) return;
      setState({ ...IDLE, path });
      onChanged();
    } catch (e) {
      if (mine === gen.current) setState({ ...IDLE, error: (e as Error).message });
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
