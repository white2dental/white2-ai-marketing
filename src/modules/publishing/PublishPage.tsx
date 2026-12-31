import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { DataError } from '../../services/errors';
import { addFiles, arrangeMedia, CHANNELS, checkMedia, closePost, confirmPost, createPost, kindOf, listPosts, mediaBlob, savePost, type PostMedia, type PublishPost } from '../../services/publishService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { CHANNEL_NAME, channelState, fileError, moveUp } from './postView';

type Act = (fn: () => Promise<void>) => Promise<boolean>;

/** 완성된 이미지·영상을 담아 매체별로 올릴 준비를 한다. 실제 업로드는 미연동 */
export function PublishPage() {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK.editor);
  const { data, error, loading, reload } = useAsyncData(useCallback(() => listPosts(), []));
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
          <p className="muted">완성된 이미지나 영상을 담으면 매체별로 올릴 수 있는지 확인합니다. 실제 업로드: 미연동</p>
        </div>
        <Link className="btn" to="/publishing/connections">계정 연결 확인</Link>
      </div>
      {error && <div className="alert alert-error" role="alert">{error.kind === 'schema_missing' ? '업로드 준비 기능이 아직 운영 DB에 적용되지 않았습니다.' : error.message}</div>}
      {failed && <div className="alert alert-error" role="alert">{failed}</div>}
      {data && canEdit && <NewPost busy={busy} act={act} />}
      {data?.length === 0 && <p className="muted">아직 담은 콘텐츠가 없습니다. 단톡방에서 초안을 확정하면 여기에 자동으로 들어옵니다.</p>}
      {data?.map((p) => <PostPanel key={p.id} post={p} busy={busy} act={act} canEdit={canEdit} canApprove={hasMinRole(profile, ROLE_RANK.admin)} />)}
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

function PostPanel({ post: p, busy, act, canEdit, canApprove }: { post: PublishPost; busy: boolean; act: Act; canEdit: boolean; canApprove: boolean }) {
  const [edit, setEdit] = useState<{ title: string; body: string } | null>(null);
  const [safe, setSafe] = useState(false);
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
          const s = channelState(p, c);
          return (
            <li key={c}><b>{CHANNEL_NAME[c]}</b> <Badge tone={s.tone}>{s.label}</Badge>
              {s.why.length > 0 && <span className="small muted">{s.why.join(' · ')}</span>}
              {s.link && <a className="small" href={s.link} target="_blank" rel="noreferrer">게시물 보기</a>}</li>
          );
        })}
      </ul>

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
            <div className="row-gap post-confirm">
              <label><input type="checkbox" checked={safe} disabled={busy} onChange={(e) => setSafe(e.target.checked)} /> 환자 사진이나 환자 정보가 없습니다</label>
              <button className="btn btn-primary" disabled={busy || !safe} onClick={() => void act(() => confirmPost(p.id, safe))}>이대로 확정</button>
            </div>
          )}
        </>
      )}
      {p.status === 'confirmed' && canApprove && !sent && <div className="row-gap"><button className="btn" disabled={busy} onClick={() => void act(() => closePost(p.id, 'draft'))}>확정 풀고 고치기</button></div>}
    </Panel>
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
