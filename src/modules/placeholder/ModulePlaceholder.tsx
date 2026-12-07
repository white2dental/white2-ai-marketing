import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { STATUS_LABELS, type ModuleDef } from '../registry';

/** 아직 개발되지 않은 모듈: 작동하는 것처럼 보이지 않도록 계획만 표시 */
export function ModulePlaceholder({ module }: { module: ModuleDef }) {
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            {module.nameKo} <span className="muted h-sub">{module.name}</span>
          </h1>
          <p className="muted">{module.summary}</p>
        </div>
        <Badge tone="offline">
          {STATUS_LABELS[module.status]} · Phase {module.phase}
        </Badge>
      </div>
      <div className="alert alert-info" role="status">
        이 모듈은 아직 개발되지 않았습니다. 화면에 표시되는 기능은 없으며, 데이터 구조만 준비되어 있습니다.
      </div>
      <div className="grid-2">
        <Panel title="계획된 기능">
          <ul className="plain-list">
            {module.plannedFeatures.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </Panel>
        <Panel title="준비된 데이터베이스 테이블">
          {module.tables.length ? (
            <ul className="plain-list">
              {module.tables.map((t) => (
                <li key={t}>
                  <code>{t}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">해당 Phase에서 스키마를 추가합니다.</p>
          )}
        </Panel>
      </div>
    </div>
  );
}
