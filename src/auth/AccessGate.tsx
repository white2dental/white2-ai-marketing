import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './AuthContext';

/**
 * 인증 + 관리자 승인 상태가 'ready' 일 때만 children(내부 페이지)을 렌더링합니다.
 * 내부 데이터 요청은 모두 children 안에서만 발생하므로, 미인증 상태에서는 어떤 데이터도 조회하지 않습니다.
 * (실제 데이터 보호는 DB의 RLS가 담당하며, 이 컴포넌트는 UI 차원의 차단입니다.)
 */
export function AccessGate({ children }: { children: ReactNode }) {
  const { status, profile, error, signOut, refreshProfile } = useAuth();
  const location = useLocation();

  if (status === 'loading') {
    return <div className="auth-screen"><div className="auth-card">인증 상태 확인 중…</div></div>;
  }
  if (status === 'signed_out') {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (status === 'ready') return <>{children}</>;

  let title = '접근할 수 없습니다';
  let body: ReactNode = error;
  if (status === 'not_admin') {
    title = '승인되지 않은 계정';
    body = '이 계정은 관리자 목록에 등록되어 있지 않습니다. 소유자에게 관리자 승인을 요청하십시오.';
  } else if (status === 'inactive') {
    title = '비활성화된 관리자 계정';
    body = `${profile?.email ?? ''} 계정은 현재 비활성화 상태입니다.`;
  } else if (status === 'schema_missing') {
    title = '데이터베이스 설정 미완료';
    body = error;
  }

  return (
    <div className="auth-screen">
      <div className="auth-card" role="alert">
        <div className="auth-brand">WHITE E AI MARKETING CENTER</div>
        <h1>{title}</h1>
        <p>{body}</p>
        <div className="row-gap">
          <button className="btn" onClick={() => void refreshProfile()}>다시 확인</button>
          <button className="btn btn-primary" onClick={() => void signOut()}>로그아웃</button>
        </div>
      </div>
    </div>
  );
}
