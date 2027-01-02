import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { MediaReview } from './MediaReview';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { DataError } from '../../services/errors';
import { startMediaReview, type MediaReview as Review } from '../../services/mediaReviewService';
import { addFiles, arrangeMedia, CHANNELS, checkMedia, closePost, confirmPost, createPost, kindOf, listPosts, mediaBlob, publishSwitches, recheckDelivery, resolveDelivery, savePost, SENDABLE, sendPost, type PostChannel, type PostMedia, type PublishPost, type PublishSwitches } from '../../services/publishService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { canDeny, canSend, CHANNEL_NAME, channelState, fileError, followUp, inProgress, mixedRatio, moveUp, unclear } from './postView';

type Act = (fn: () => Promise<void>) => Promise<boolean>;

/** 한 매체가 안 되어도 나머지는 올린다 */
async function sendAll(id: string, channels: PostChannel[], confirmId: string | null | undefined, approved: (c: PostChannel) => boolean, automatic = false): Promise<void> {
  const r = await Promise.allSettled(channels.map((c) => sendPost(id, c, confirmId, approved(c), automatic)));
  const bad = r.flatMap((x, i) => (x.status === 'rejected' ? [`${CHANNEL_NAME[channels[i]]}: ${x.reason instanceof Error ? x.reason.message : String(x.reason)}`] : []));
  if (bad.length) throw new DataError('invalid', bad.join(' / '));
}

/** 완성된 이미지·영상을 담아 확정하고, 확정한 콘텐츠를 매체에 올린다. 유튜브·틱톡 업로드는 미연동 */
export function PublishPage() {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK.editor);
  const { data, error, loading, reload } = useAsyncData(useCallback(() => listPosts(), []));
  const { data: on } = useAsyncData(useCallback(() => publishSwitches(), []));
  const waiting = data?.some((p) => inProgress(p)) ?? false;
  useEffect(() => {
    if (!waiting || loading) return;
    const t = setTimeout(reload, 5000);
    return () => clearTimeout(t);
  }, [waiting, loading, reload]);
  const [working, setBusy] = useState(false);
  // 목록이 새로 올 때까지 잠근다. 옛 순서를 보고 누르면 다른 파일이 빠질 수 있다
  const busy = working || loading;
  const [failed, setFailed] = useState<string | null>(null);
  const act: Act = async (fn) => {
    setBusy(true);
    setFailed(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
      reload();
    }
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">업로드 준비</h1>
          <p className="muted">완성된 이미지나 영상을 담아 확정하면 다른 AI가 실제 파일을 검수하고, 통과한 이미지는 인스타그램·페이스북·스레드에, 영상은 인스타그램·페이스북 릴스로 올릴 수 있습니다. 유튜브·틱톡과 스레드 영상: 미연동</p>
        </div>
        <Link className="btn" to="/publishing/connections">계정 연결 확인</Link>
      </div>
      {error && <div className="alert alert-error" role="alert">{error.kind === 'schema_missing' ? '업로드 준비 기능이 아직 운영 DB에 적용되지 않았습니다.' : error.message}</div>}
      {failed && <div className="alert alert-error" role="alert">{failed}</div>}
      {data && canEdit && <NewPost busy={busy} act={act} />}
      {data?.length === 0 && <p className="muted">아직 담은 콘텐츠가 없습니다. 단톡방에서 초안을 확정하면 여기에 자동으로 들어옵니다.</p>}
      {data?.map((p) => <PostPanel key={p.id} post={p} busy={busy} act={act} reload={reload} on={on} canEdit={canEdit} canApprove={hasMinRole(profile, ROLE_RANK.admin)} />)}
    </div>
  );
}

function NewPost({ busy, act }: { busy: boolean; act: Act }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [round, setRound] = useState(0);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    const ok = await act(() => createPost(title, body, files));
    setSaving(false);
    if (ok) {
      setTitle(''); setBody(''); setFiles([]);
      setRound((n) => n + 1); // 파일 선택 칸 비우기
    }
  };
  return (
    <Panel title="새로 담기" subtitle="이미지 여러 장(최대 10장) 또는 MP4 영상 1개(50MB까지)">
      <label className="post-field"><span className="field-label">이미지 또는 영상</span>
        <input key={round} type="file" multiple accept="image/png,image/jpeg,image/webp,video/mp4" disabled={busy} onChange={(e) => setFiles([...(e.target.files ?? [])])} /></label>
      <TextFields {...{ title, body, busy, setTitle, setBody }} />
      <div className="row-gap"><button className="btn btn-primary" disabled={busy || !title.trim() || !files.length} onClick={() => void save()}>{saving ? '올리는 중…' : '업로드 준비에 담기'}</button></div>
    </Panel>
  );
}

function TextFields({ title, body, busy, setTitle, setBody }: { title: string; body: string; busy: boolean; setTitle: (s: string) => void; setBody: (s: string) => void }) {
  return (
    <>
      <label className="post-field"><span className="field-label">제목 (유튜브에서는 영상 제목으로 쓰입니다)</span>
        <input value={title} maxLength={100} disabled={busy} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="post-field"><span className="field-label">게시글 (해시태그 포함)</span>
        <textarea rows={5} value={body} maxLength={5000} disabled={busy} onChange={(e) => setBody(e.target.value)} /></label>
    </>
  );
}

function PostPanel({ post: p, busy, act, reload, on, canEdit, canApprove }: { post: PublishPost; busy: boolean; act: Act; reload: () => void; on: PublishSwitches | null; canEdit: boolean; canApprove: boolean }) {
  const [edit, setEdit] = useState<{ title: string; body: string } | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const passed = review?.verdict === 'pass' && review.current;
  // 통과하면 서버가 승인한 매체에 이어서 올린다. 그 기록이 보일 때까지 목록을 다시 읽는다
  const following = followUp(p, review);
  useEffect(() => {
    if (!following || busy) return;
    const t = setTimeout(reload, 3000);
    return () => clearTimeout(t);
  }, [following, busy, reload]);
  const draft = p.status === 'draft' && canEdit;
  const ids = p.media.map((m) => m.id);
  const pending = p.media.filter((m) => m.check === 'pending');
  const sent = p.deliveries.some((d) => !['not_sent', 'rejected'].includes(d.status));
  const add = (files: File[]) => act(async () => {
    if (kindOf(files) !== p.kind) throw new DataError('invalid', p.kind === 'image' ? '이미지 묶음에는 이미지만 더할 수 있습니다.' : '영상은 1개만 넣을 수 있습니다.');
    if (p.media.length + files.length > (p.kind === 'image' ? 10 : 1)) throw new DataError('invalid', p.kind === 'image' ? '이미지는 모두 10장까지입니다.' : '기존 영상을 뺀 뒤 넣어 주세요.');
    await addFiles(p.id, p.kind, files);
  });
  return (
    <Panel title={p.title} subtitle={`${p.kind === 'image' ? `이미지 ${p.media.length}장` : '영상'} · ${fmtDateTime(p.updated_at)}${p.source_room_id ? ' · 단톡방에서 확정' : ''}`}
      actions={<Badge tone={p.status === 'confirmed' ? 'good' : 'warning'}>{p.status === 'confirmed' ? '확정됨' : '확정 전'}</Badge>}>
      <ul className="post-media">
        {p.media.map((m, i) => (
          <li key={m.id}>
            <MediaPreview media={m} label={`${p.title} ${i + 1}`} />
            {m.check === 'failed' && <p className="small error-cell">{fileError(m.error)}</p>}
            {draft && (
              <div className="row-gap">
                {i > 0 && <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => arrangeMedia(p.id, moveUp(ids, i)))} aria-label={`${i + 1}번째를 앞으로`}>앞으로</button>}
                <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => arrangeMedia(p.id, ids.filter((x) => x !== m.id)))} aria-label={`${i + 1}번째 빼기`}>빼기</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {edit ? (
        <>
          <TextFields {...edit} busy={busy} setTitle={(title) => setEdit({ ...edit, title })} setBody={(body) => setEdit({ ...edit, body })} />
          <div className="row-gap">
            <button className="btn btn-primary" disabled={busy || !edit.title.trim()} onClick={() => void act(async () => { await savePost(p.id, edit.title, edit.body); setEdit(null); })}>글 저장</button>
            <button className="btn" disabled={busy} onClick={() => setEdit(null)}>취소</button>
          </div>
        </>
      ) : p.body && <details><summary>게시글 보기</summary><p className="small pre-wrap">{p.body}</p></details>}

      <ul className="post-channels" aria-label="매체별 상태">
        {CHANNELS.map((c) => {
          const s = channelState(p, c, passed);
          const live = p.deliveries.find((d) => d.channel === c && d.status === 'published');
          return (
            <li key={c}><b>{CHANNEL_NAME[c]}</b> <Badge tone={s.tone}>{s.label}</Badge>
              {s.why.length > 0 && <span className="small muted">{s.why.join(' · ')}</span>}
              {s.link && <a className="small" href={s.link} target="_blank" rel="noreferrer">게시물 보기</a>}
              {canApprove && live && <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => recheckDelivery(live.id))}>매체에서 다시 확인</button>}</li>
          );
        })}
      </ul>

      <MediaReview postId={p.id} kind={p.kind} version={p.updated_at} confirmed={p.status === 'confirmed'} canEdit={canEdit} onReview={setReview} />

      {draft && !edit && (
        <>
          {p.issues.common.length > 0 && <p className="small error-cell">{p.issues.common.join(' · ')}</p>}
          <div className="row-gap">
            <button className="btn" disabled={busy} onClick={() => setEdit({ title: p.title, body: p.body })}>글 고치기</button>
            <label className="btn">파일 더하기
              <input className="sr-only" type="file" multiple={p.kind === 'image'} accept={p.kind === 'image' ? 'image/png,image/jpeg,image/webp' : 'video/mp4'} disabled={busy}
                onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void add(f); }} /></label>
            {pending.length > 0 && <button className="btn" disabled={busy} onClick={() => void act(async () => { for (const m of pending) await checkMedia(m.id); })}>파일 다시 확인</button>}
            <button className="btn" disabled={busy} onClick={() => { if (window.confirm(`"${p.title}"을(를) 목록에서 뺄까요?`)) void act(() => closePost(p.id, 'cancelled')); }}>목록에서 빼기</button>
          </div>
          {canApprove && p.issues.common.length === 0 && (
            // 내용이 바뀌면 확인란과 고른 매체를 처음부터 다시 고르게 한다
            <ConfirmRow key={p.updated_at} post={p} busy={busy} act={act} on={on} />
          )}
        </>
      )}
      {p.status === 'confirmed' && canApprove && <SendPanel post={p} busy={busy} act={act} on={on} review={review} passed={passed} />}
      {p.status === 'confirmed' && canApprove && !sent && <div className="row-gap"><button className="btn" disabled={busy} onClick={() => void act(() => closePost(p.id, 'draft'))}>확정 풀고 고치기</button></div>}
    </Panel>
  );
}

/** 확정. 매체를 함께 고르면 이어서 검수하고, 통과하면 그 승인으로 서버가 올린다(브라우저를 닫아도 된다) */
function ConfirmRow({ post: p, busy, act, on }: { post: PublishPost; busy: boolean; act: Act; on: PublishSwitches | null }) {
  const [safe, setSafe] = useState(false);
  const [goal, setGoal] = useState<PostChannel[]>([]);
  const fit = on?.publishing && on.review ? SENDABLE[p.kind].filter((c) => !p.issues.channels[c].length) : [];
  const goNow = fit.filter((c) => goal.includes(c));
  return (
    <div className="row-gap post-confirm">
      <label><input type="checkbox" checked={safe} disabled={busy} onChange={(e) => setSafe(e.target.checked)} /> 환자 사진이나 환자 정보가 없습니다</label>
      {fit.map((c) => (
        <label key={c}><input type="checkbox" checked={goal.includes(c)} disabled={busy} onChange={(e) => setGoal(e.target.checked ? [...goal, c] : goal.filter((x) => x !== c))} /> {CHANNEL_NAME[c]}에 올리기</label>
      ))}
      <button className="btn btn-primary" disabled={busy || !safe} onClick={() => void act(async () => { const confirmed = await confirmPost(p.id, safe, goNow, p.updated_at);
        // 같은 내용을 전에 검수했으면 다시 부르지 않고 그 결과로 올린다(통과가 아니면 서버가 거부)
        if (goNow.length && !await startMediaReview(p.id)) await sendAll(p.id, goNow, confirmed, () => true, true);
      })}>{goNow.length ? '확정하고 검수 통과하면 공개로 올리기' : '이대로 확정'}</button>
      {goNow.length > 0 && <span className="small muted">글과 파일이 구글 Gemini로 전송되고 비용이 듭니다. 고칠 점이 나오면 올리지 않습니다.</span>}
    </div>
  );
}

/** 매체를 골라 올린다. 누르면 실제로 공개되므로 한 번 더 묻는다 */
function SendPanel({ post: p, busy, act, on, review, passed }: { post: PublishPost; busy: boolean; act: Act; on: PublishSwitches | null; review: Review | null; passed: boolean }) {
  const [off, setOff] = useState<PostChannel[]>([]);
  const able = SENDABLE[p.kind].filter((c) => canSend(p, c));
  const picked = able.filter((c) => !off.includes(c));
  const send = () => {
    // 확정할 때 이미 승인한 매체는 다시 묻지 않는다
    const approved = (c: PostChannel) => p.approved_channels?.includes(c) ?? false;
    if (!picked.every(approved) && !window.confirm(`${picked.map((c) => CHANNEL_NAME[c]).join(', ')}에 지금 공개로 올릴까요?\n올린 뒤에는 이 화면에서 지울 수 없습니다.`)) return;
    void act(() => sendAll(p.id, picked, p.confirm_id, approved));
  };
  return (
    <>
      {unclear(p).map((d) => (
        <div key={d.id} className="alert alert-warning">
          <div>{CHANNEL_NAME[d.channel]}에 올라갔는지 확실하지 않습니다. 먼저 “매체에서 다시 확인”을 눌러 주세요. {canDeny(d) ? '그래도 알 수 없으면 매체를 직접 열어 확인한 뒤 정리해 주세요.' : d.channel === 'facebook' ? '페이스북 릴스는 실패를 확정할 방법이 없어 두 번 올라가지 않도록 다시 올리기를 막아 둡니다. 꼭 다시 올려야 하면 페이지에 없는 것을 직접 확인한 뒤 새로 담아 주세요.' : '매체가 실패나 만료(24시간)를 알려 주기 전에는 두 번 올라가지 않도록 다시 올리기를 막아 둡니다.'}</div>
          <div className="row-gap">
            <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => recheckDelivery(d.id))}>매체에서 다시 확인</button>
            {d.status === 'uncertain' && (
              <>
                <button className="btn btn-sm" disabled={busy} onClick={() => void act(() => resolveDelivery(d.id, true))}>올라가 있음</button>
                {canDeny(d) && <button className="btn btn-sm" disabled={busy} onClick={() => { if (window.confirm(`${CHANNEL_NAME[d.channel]}에 이 게시물이 없는 것을 직접 확인했나요? 다시 올릴 수 있게 됩니다.`)) void act(() => resolveDelivery(d.id, false)); }}>올라가지 않음</button>}
              </>
            )}
          </div>
        </div>
      ))}
      {able.length > 0 && (!passed ? <p className="small muted">{review?.status === 'done' && review.current ? '검수에서 확인할 점이 나와 올릴 수 없습니다. 확정을 풀고 고친 뒤 다시 확정해 주세요.'
        : p.approved_channels?.length ? `검수를 통과하면 ${p.approved_channels.map((c) => CHANNEL_NAME[c]).join(', ')}에 바로 공개로 올라갑니다.` : '실제 파일 검수를 통과하면 올릴 수 있습니다.'}{on && !on.review && <> 지금은 <Link to="/settings">설정</Link>의 “품질 검수”가 꺼져 있습니다.</>}</p> : on?.publishing === false ? <p className="small muted">업로드 스위치가 꺼져 있어 아직 올릴 수 없습니다. <Link to="/settings">설정</Link>의 “발행”을 켜면 올리기 버튼이 나옵니다.</p> : followUp(p, review) ? <p className="small muted">검수를 통과해 승인한 매체에 올리기를 시작하고 있습니다.</p> : on && (
        <div className="row-gap post-confirm">
          {able.map((c) => (
            <label key={c}><input type="checkbox" checked={!off.includes(c)} disabled={busy} onChange={(e) => setOff(e.target.checked ? off.filter((x) => x !== c) : [...off, c])} /> {CHANNEL_NAME[c]}</label>
          ))}
          <button className="btn btn-primary" disabled={busy || !picked.length} onClick={send}>선택한 매체에 올리기</button>
          {picked.includes('instagram') && mixedRatio(p) && <span className="small muted">이미지 비율이 서로 다릅니다. 인스타그램은 첫 장에 맞춰 나머지를 자릅니다.</span>}
        </div>
      ))}
    </>
  );
}

/** 비공개 파일을 내려받아 보여준다. 영상은 크므로 누를 때만 받는다 */
function MediaPreview({ media: m, label }: { media: PostMedia; label: string }) {
  const video = m.mime === 'video/mp4';
  const [want, setWant] = useState(!video);
  const [url, setUrl] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    if (!want) return;
    let alive = true, made: string | null = null;
    mediaBlob(m.path).then((b) => { if (alive) setUrl(made = URL.createObjectURL(b)); }, () => { if (alive) setBad(true); });
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [want, m.path]);
  if (bad) return <div className="post-thumb muted small">불러오지 못했습니다</div>;
  if (!want) return <button className="post-thumb" onClick={() => setWant(true)}>영상 보기{m.duration_ms ? ` (${Math.round(m.duration_ms / 1000)}초)` : ''}</button>;
  if (!url) return <div className="post-thumb muted small">불러오는 중…</div>;
  return video ? <video className="post-thumb" src={url} controls aria-label={label} /> : <img className="post-thumb" src={url} alt={label} />;
}
