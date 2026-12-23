import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { Panel } from '../../components/ui/Panel';
import { copyText, downloadBlob } from '../../lib/studio/export';
import { derive, packageZip } from '../../lib/studio/postPackage';
import type { PublishChannel, StudioDetail } from '../../lib/studio/types';
import { CHANNEL_LABELS } from '../../lib/studio/formats';
import { downloadAsset, fetchPlanLinks, getStudio } from '../../services/studioService';

/** 승인본 전용. 채널을 바꾸면 key 로 새로 마운트해 진행 중이던 확인 결과를 버린다 */
export function PostPackagePanel({ d, channel }: { d: StudioDetail; channel: PublishChannel }) {
  const [note, setNote] = useState('');
  const [manual, setManual] = useState(false);
  const [st, setSt] = useState<{ d?: StudioDetail; x?: ReturnType<typeof derive>; built?: Blob | Error }>({});
  const seq = useRef(0);
  const check = useCallback(() => fetchPlanLinks(d.content.id)
    .then(async (l) => derive(await getStudio(d.content.id), l, d.content.current_version_id, channel))
    .catch(() => derive(d, null, undefined, channel)), [d, channel]);
  const run = useCallback(async (zip?: boolean) => {
    const n = ++seq.current, live = () => n === seq.current;
    const x = await check();
    const built = !live() || x.reasons.length ? undefined : await packageZip(x, downloadAsset).catch((e: Error) => e);
    const y = zip && built instanceof Blob && live() ? await check() : x;
    if (!live()) return;
    const ok = y.key === x.key && !y.reasons.length;
    setSt({ d, x: ok || y.reasons.length ? y : { ...y, reasons: ['확인 중 상태 변경'] }, built: ok ? built : undefined });
    if (zip && ok && built instanceof Blob) downloadBlob(built, `${x.base}.zip`);
  }, [d, check]);
  useEffect(() => (void run(), () => void ++seq.current), [run]);
  const again = (zip?: boolean) => (setNote(''), setManual(false), setSt({}), void run(zip));
  // 복사 직전에도 승인 상태를 다시 확인한다(다른 화면에서 철회·교체됐을 수 있음)
  const copy = async (part?: string) => {
    const n = ++seq.current;
    setNote('');
    setManual(false);
    const y = await check();
    if (n !== seq.current) return;
    if (y.key !== st.x?.key || y.reasons.length) return setSt({ d, x: y.reasons.length ? y : { ...y, reasons: ['확인 중 상태 변경'] } });
    const ok = await copyText(part || y.text);
    if (n !== seq.current) return;
    setManual(!ok);
    setNote(ok ? (part ? '선택한 글을 복사했습니다.' : '게시글을 복사했습니다.') : '자동 복사가 막혔습니다. 30초 안에 아래 글을 직접 선택해 복사하십시오(1회).');
  };
  // 글 칸에서 직접 복사(Ctrl+C·우클릭)해도 같은 확인을 거친다. 자동 복사가 막힌 때만 확인 직후 1회 그대로 허용한다
  const onCopy = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (manual) {
      setManual(false);
      return setNote('');
    }
    e.preventDefault();
    const { value, selectionStart, selectionEnd } = e.currentTarget;
    void copy(value.slice(selectionStart, selectionEnd));
  };
  useEffect(() => {
    if (!manual) return;
    const t = setTimeout(() => (setManual(false), setNote('')), 30_000);
    return () => clearTimeout(t);
  }, [manual]);
  const done = st.d === d, x = (done && st.x) || derive(d, undefined, undefined, channel), final = done && st.built instanceof Blob;
  const why = [...x.reasons, st.built instanceof Error ? `PNG 검증 실패: ${st.built.message}` : ''].filter(Boolean).join(', ');

  return (
    <Panel title={`게시용 패키지 — ${CHANNEL_LABELS[channel]}`} subtitle="수동 게시용(자동 게시 미연동)">
      <div className={`alert alert-${final ? 'success' : done ? 'warning' : 'info'}`} role="status">
        {final ? `최종본 · 승인된 v${x.cur?.version_no} (PNG 반영 확인)` : done ? `내부 초안 — 외부 게시 금지 (${why})` : '검증 중 — 최종본 아님(게시 금지)'}
      </div>
      <div className="row-gap">
        <button className="btn btn-primary" disabled={!final} onClick={() => again(true)}>ZIP 받기(PNG {x.order.length}장+TXT)</button>
        <button className="btn" disabled={!final || !x.text} onClick={() => void copy()}>승인본 게시글 복사</button>
        <button className="btn" onClick={() => again()}>다시 확인</button>
        <span className="muted small" aria-live="polite">{note}</span>
      </div>
      {final && x.text && <textarea readOnly rows={6} value={x.text} onCopy={onCopy} onDragStart={(e) => e.preventDefault()} aria-label="승인본 게시글" style={{ width: '100%' }} />}
    </Panel>
  );
}
