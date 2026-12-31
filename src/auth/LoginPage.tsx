import { useState, type FormEvent } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from './AuthContext';

export function LoginPage() {
  const { status, error, signIn } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // 로그인 이후의 모든 상태(승인/미승인/비활성/오류)는 AccessGate 가 안내합니다.
  if (status !== 'signed_out' && status !== 'loading') return <Navigate to="/" replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    const err = await signIn(email.trim(), password);
    setBusy(false);
    if (err) setMessage(err);
  }

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={onSubmit} aria-labelledby="login-title">
        <div className="auth-brand">AI 마케팅 운영센터</div>
        <h1 id="login-title">관리자 로그인</h1>
        <p className="muted">승인된 관리자 계정만 접속할 수 있습니다. 회원가입은 제공하지 않습니다.</p>
        <label>
          이메일
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          비밀번호
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {!message && status === 'signed_out' && error && <div className="alert alert-warning" role="status">{error}</div>}
        {message && (
          <div className="alert alert-error" role="alert">
            {message}
          </div>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || status === 'loading'}>
          {busy ? '확인 중…' : '로그인'}
        </button>
      </form>
    </div>
  );
}
