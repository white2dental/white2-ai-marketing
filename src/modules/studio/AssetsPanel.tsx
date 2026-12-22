import { useState, type FormEvent } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { sha256Hex } from '../../lib/studio/export';
import { buildBackgroundPrompt, mockImageProvider } from '../../lib/studio/imageAdapter';
import type { StudioAsset } from '../../lib/studio/types';
import { addMockBackground, checkUpload, uploadAsset, verifyAssetOnServer } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';
import { IngestTestPanel } from './IngestTestPanel';
import { assetLabel } from './studioLogic';

const SENS_LABEL: Record<string, string> = { none: '일반', staff_face: '의료진 얼굴', clinical: '임상', patient_identifiable: '환자 식별 가능' };

/** 자산: 비공개 저장소 업로드(15MB·png/jpeg/webp) + 모의 배경. 외부 AI 로 보내는 기능은 없다 */
export function AssetsPanel({ contentId, assets, canEdit, open, onChanged }: {
  contentId: string;
  assets: StudioAsset[];
  canEdit: boolean;
  open: boolean;
  onChanged: () => void;
}) {
  // 세션 세대: 토큰이 바뀔 때마다(로그아웃 포함) 1 증가. 토큰은 비교에만 쓴다
  const token = useAuth().session?.access_token;
  const [session, setSession] = useState({ token, gen: 0 });
  if (session.token !== token) setSession({ token, gen: session.gen + 1 });
  const [file, setFile] = useState<File | null>(null);
  const [role, setRole] = useState('facility_photo');
  const [sens, setSens] = useState('none');
  const [consent, setConsent] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const sensitiveRole = role === 'clinical_photo' || role === 'doctor_photo';

  const upload = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    const problem = checkUpload(file);
    if (problem) return setError(new DataError('invalid', problem));
    setBusy(true);
    setError(null);
    try {
      const buf = await file.arrayBuffer();
      const bmp = await createImageBitmap(file);
      const r = await uploadAsset({ contentId, file, role, sensitivity: sens, consentRef: consent.trim(), width: bmp.width, height: bmp.height, sha256: await sha256Hex(buf) });
      bmp.close();
      // 등록 직후 서버 SHA-256·실제 형식 검증(실패해도 등록은 유지, 승인 게이트에서 다시 막힘)
      try {
        await verifyAssetOnServer(r.asset_id);
      } catch (ve) {
        setError(ve instanceof DataError ? ve : toDataError(ve));
      }
      setFile(null);
      setConsent('');
      onChanged();
    } catch (err) {
      setError(err instanceof DataError ? err : toDataError(err));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (assetId: string) => {
    setBusy(true);
    setError(null);
    try {
      await verifyAssetOnServer(assetId);
      onChanged();
    } catch (err) {
      setError(err instanceof DataError ? err : toDataError(err));
    } finally {
      setBusy(false);
    }
  };

  const mock = async () => {
    setBusy(true);
    setError(null);
    try {
      // 공급사 adapter(mock) 규칙 그대로 적용: 글자·얼굴·임상 묘사 금지 프롬프트
      const r = await mockImageProvider.generate({ purpose: 'background', prompt: buildBackgroundPrompt(prompt), ratio: '1:1', width: 1080, height: 1080, seed: Date.now() % 100000 });
      await addMockBackground(contentId, String(r.meta.prompt), Number(r.meta.seed));
      onChanged();
    } catch (err) {
      setError(err instanceof DataError ? err : err instanceof Error ? new DataError('invalid', err.message) : toDataError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="자산" subtitle="비공개 저장소(공개 URL 없음). 로고·의료진·임상 사진·최종 artwork 는 자동 잠금(변형 금지)되며 외부 AI 로 보내지지 않습니다.">
      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {assets.length === 0 ? <div className="muted">등록된 자산이 없습니다.</div> : (
        <ul className="notice-list">
          {assets.map((a) => (
            <li key={a.id}>
              <span className="notice-title">{assetLabel(a)}{a.width ? ` · ${a.width}×${a.height}` : ''}</span>
              {a.is_mock && <Badge tone="warning">모의 · 승인 불가</Badge>}
              {a.locked && <Badge tone="info">잠금</Badge>}
              {a.sensitivity !== 'none' && <Badge tone={a.consent_ref ? 'neutral' : 'serious'}>{SENS_LABEL[a.sensitivity]}{a.consent_ref ? ' · 동의 근거 있음' : ' · 동의 근거 없음'}</Badge>}
              {!a.is_mock && (
                <Badge tone={a.sha256_source === 'server_verified' ? 'good' : a.sha256_source === 'mismatch' ? 'critical' : 'warning'}>
                  {a.sha256_source === 'server_verified' ? '서버 검증됨' : a.sha256_source === 'mismatch' ? '서버 검증 불일치' : '서버 검증 전'}
                </Badge>
              )}
              {canEdit && !a.is_mock && a.sha256_source !== 'server_verified' && (
                <button className="btn btn-sm" disabled={busy} onClick={() => void verify(a.id)}>서버 검증</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && open && (
        <>
          <form className="form-grid" onSubmit={upload}>
            <label>파일(PNG·JPG·WEBP, 15MB 이하)<input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
            <label>역할
              <select value={role} onChange={(e) => { setRole(e.target.value); if (e.target.value === 'clinical_photo') setSens('clinical'); else if (e.target.value === 'doctor_photo') setSens('staff_face'); }}>
                <option value="logo">로고(잠금)</option>
                <option value="doctor_photo">의료진 사진(잠금)</option>
                <option value="clinical_photo">임상 사진(잠금·동의 필요)</option>
                <option value="facility_photo">시설 사진</option>
                <option value="final_artwork">최종 artwork(잠금)</option>
                <option value="reference">레퍼런스</option>
                <option value="other">기타</option>
              </select>
            </label>
            <label>민감도
              <select value={sens} onChange={(e) => setSens(e.target.value)}>
                {Object.entries(SENS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            {(sens !== 'none' || sensitiveRole) && (
              <label>동의·확인 근거(문서 번호 등, 환자 이름 금지)<input value={consent} maxLength={120} onChange={(e) => setConsent(e.target.value)} /></label>
            )}
            {sens === 'patient_identifiable' && <div className="alert alert-warning span-2">환자 식별 가능 사진은 별도 권한·동의·보안 검토 전에는 사용하지 않는 것을 원칙으로 합니다. 동의 근거 없이 결과물에 넣으면 검사에서 차단됩니다.</div>}
            <div className="span-2 row-gap"><button className="btn" disabled={!file || busy}>{busy ? '처리 중…' : '업로드'}</button></div>
          </form>
          <div className="form-grid">
            <label className="span-2">AI 배경(모의) 콘셉트 — 실제 생성 아님, 승인 불가
              <input value={prompt} maxLength={300} onChange={(e) => setPrompt(e.target.value)} placeholder="예: 밝은 진료실 대기 공간, 부드러운 자연광" />
            </label>
            <div className="span-2 row-gap"><button className="btn" onClick={mock} disabled={busy || !prompt.trim()}>모의 배경 추가</button><span className="muted small">실제 이미지 생성: 미연동</span></div>
          </div>
        </>
      )}
      {/* 활성 세션에서만 표시. 같은 사용자라도 세션이 바뀌면 적재·미리보기를 모두 버린다 */}
      {token && canEdit && open && <IngestTestPanel key={`${contentId}:${session.gen}`} contentId={contentId} onChanged={onChanged} />}
    </Panel>
  );
}
