import { NavLink } from 'react-router-dom';
import { MODULES } from '../../modules/registry';
import { Icon } from './icons';
import { MAIN_NAV } from './nav';

const item = ({ isActive }: { isActive: boolean }) => `nav-item ${isActive ? 'active' : ''}`;

export function Sidebar({ open, onNavigate }: { open: boolean; onNavigate: () => void }) {
  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`} aria-label="주 메뉴">
      <div className="sidebar-brand">AI 마케팅 운영센터</div>
      <nav onClick={(e) => { if ((e.target as HTMLElement).closest('a')) onNavigate(); }}>
        {MAIN_NAV.map((n) => <NavLink key={n.to} to={n.to} end={n.to === '/'} className={item}><Icon name={n.icon} />{n.label}</NavLink>)}
        <div className="nav-space" />
        <NavLink to="/collaboration" end className={item}><Icon name="list" />작업 기록</NavLink>
        <details className="nav-more">
          <summary className="nav-item"><Icon name="more" />준비 중인 기능</summary>
          {MODULES.filter((m) => m.status === 'planned').map((m) => <NavLink key={m.id} to={m.path} className={item}>{m.nameKo}</NavLink>)}
        </details>
        <NavLink to="/settings" className={item}><Icon name="gear" />설정</NavLink>
      </nav>
    </aside>
  );
}
