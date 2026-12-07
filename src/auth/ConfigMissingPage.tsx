export function ConfigMissingPage({ problems, fatal }: { problems: string[]; fatal: boolean }) {
  return (
    <div className="auth-screen">
      <div className="auth-card auth-card-wide" role="alert">
        <div className="auth-brand">WHITE E AI MARKETING CENTER</div>
        <h1>{fatal ? '보안 설정 오류 — 접속 차단' : '환경 설정 미완료 — 접속 차단'}</h1>
        <p>
          필수 환경변수가 올바르게 설정되지 않아 내부 페이지와 데이터 접근을 차단했습니다. 어떤 데이터도 요청하지 않았습니다.
        </p>
        <ul className="problem-list">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
        <p className="muted">
          설정 위치: Netlify → Site configuration → Environment variables (빌드 시점에 반영되므로 변경 후 재배포 필요).
          자세한 절차는 저장소의 docs/SETUP.md 를 참고하십시오.
        </p>
      </div>
    </div>
  );
}
