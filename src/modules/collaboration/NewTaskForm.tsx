import { useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { DataError, toDataError } from '../../services/errors';
import { createCollabTask } from '../../services/collabService';
import type { CollabAgentSummary } from '../../types/collab';
import { PRIORITY_LABELS, validateNewTask } from './collabLogic';

export function NewTaskForm({ agents, onCreated }: { agents: CollabAgentSummary[]; onCreated: (taskId: string) => void }) {
  const [title, setTitle] = useState('');
  const [taskType, setTaskType] = useState('general');
  const [instruction, setInstruction] = useState('');
  const [assignTo, setAssignTo] = useState('');
  const [priority, setPriority] = useState(3);
  const [isTest, setIsTest] = useState(true);
  const [requiresApproval, setRequiresApproval] = useState(true);
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const input = { title: title.trim(), taskType: taskType.trim(), instruction, assignTo: assignTo || null, priority, isTest, requiresApproval, maxAttempts };
    const v = validateNewTask(input);
    if (v) {
      setErr(v);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const r = await createCollabTask(input);
      onCreated(r.task_id);
    } catch (e2) {
      setErr((e2 instanceof DataError ? e2 : toDataError(e2)).message);
    } finally {
      setBusy(false);
    }
  }

  const selected = agents.find((a) => a.code === assignTo);

  return (
    <Panel title="작업 등록" subtitle="등록만으로는 AI 가 실행하지 않습니다. 담당 AI 세션에서 작업을 확인·실행해야 실행 기록이 생깁니다.">
      <form className="form-grid" onSubmit={(e) => void submit(e)}>
        <label className="span-2">
          제목
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required placeholder="예: [TEST] 협업 왕복 확인" />
        </label>
        <label>
          작업 유형 (영문 snake_case)
          <input value={taskType} onChange={(e) => setTaskType(e.target.value)} maxLength={41} placeholder="예: draft_review" />
        </label>
        <label>
          담당 AI
          <select value={assignTo} onChange={(e) => setAssignTo(e.target.value)}>
            <option value="">미배정 (대기)</option>
            {agents.map((a) => (
              <option key={a.code} value={a.code}>
                {a.name}
                {a.is_enabled ? '' : ' — 참여 중지 상태'}
              </option>
            ))}
          </select>
        </label>
        <label>
          우선순위
          <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        <label>
          최대 시도 횟수
          <input type="number" min={1} max={10} value={maxAttempts} onChange={(e) => setMaxAttempts(Number(e.target.value))} />
        </label>
        <label className="span-2">
          지시 내용
          <textarea value={instruction} onChange={(e) => setInstruction(e.target.value)} rows={6} maxLength={50000} required />
        </label>
        <label className="check">
          <input type="checkbox" checked={isTest} onChange={(e) => setIsTest(e.target.checked)} /> 테스트 작업 (운영 지표에서 제외)
        </label>
        <label className="check">
          <input type="checkbox" checked={requiresApproval} onChange={(e) => setRequiresApproval(e.target.checked)} /> 완료 전 관리자 승인 필요
        </label>
        {selected && !selected.is_enabled && (
          <div className="alert alert-warning span-2">{selected.name} 은(는) 참여 중지 상태입니다. 참여를 허용해야 작업을 읽고 실행할 수 있습니다.</div>
        )}
        {err && <div className="alert alert-error span-2">{err}</div>}
        <div className="row-gap span-2">
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? '등록 중…' : '등록'}
          </button>
        </div>
      </form>
    </Panel>
  );
}
