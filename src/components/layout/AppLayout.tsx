import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { Icon } from './icons';
import { MAIN_NAV } from './nav';
import { Sidebar } from './Sidebar';

export function AppLayout() {
  const { profile, signOut } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="app-shell">
      <Sidebar open={menuOpen} onNavigate={() => setMenuOpen(false)} />
      {menuOpen && <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
      <div className="main-col">
        <header className="topbar">
          <button className="btn btn-ghost menu-btn" onClick={() => setMenuOpen((v) => !v)} aria-label="메뉴 열기">
            ☰
          </button>
          <div className="topbar-title">AI 마케팅 운영센터</div>
          <div className="topbar-user">
            <span className="role-chip">{profile?.role_name_ko}</span>
            <span className="user-email">{profile?.display_name || profile?.email}</span>
            <button className="btn btn-ghost" onClick={() => void signOut()}>
              로그아웃
            </button>
          </div>
        </header>
        <main className="content">
          <Outlet />
        </main>
        <nav className="tabbar" aria-label="아래 메뉴">
          {MAIN_NAV.map((n) => <NavLink key={n.to} to={n.to} end={n.to === '/'}><Icon name={n.icon} />{n.short}</NavLink>)}
        </nav>
      </div>
    </div>
  );
}
