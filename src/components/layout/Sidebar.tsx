import { NavLink } from 'react-router-dom';
import { GROUP_LABELS, MODULES, type ModuleGroup } from '../../modules/registry';

const GROUP_ORDER: ModuleGroup[] = ['operations', 'production', 'insight', 'admin'];

export function Sidebar({ open, onNavigate }: { open: boolean; onNavigate: () => void }) {
  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`} aria-label="주 메뉴">
      <div className="sidebar-brand">
        <span className="brand-mark">W</span>
        <div>
          <div className="brand-title">WHITE E</div>
          <div className="brand-sub">AI Marketing Center</div>
        </div>
      </div>
      <nav>
        {GROUP_ORDER.map((g) => (
          <div key={g} className="nav-group">
            <div className="nav-group-label">{GROUP_LABELS[g]}</div>
            {MODULES.filter((m) => m.group === g)
              .sort((a, b) => a.no - b.no)
              .map((m) => (
                <NavLink
                  key={m.id}
                  to={m.path}
                  end={m.path === '/'}
                  onClick={onNavigate}
                  className={({ isActive }) => `nav-item ${isActive ? 'active' : ''} ${m.status === 'planned' ? 'planned' : ''}`}
                >
                  <span className="nav-no">{String(m.no).padStart(2, '0')}</span>
                  <span className="nav-text">{m.nameKo}</span>
                  {m.status === 'planned' && <span className="nav-tag">P{m.phase}</span>}
                </NavLink>
              ))}
          </div>
        ))}
      </nav>
    </aside>
  );
}
