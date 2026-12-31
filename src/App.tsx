import { lazy, Suspense, type ComponentType } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AccessGate } from './auth/AccessGate';
import { AuthProvider } from './auth/AuthProvider';
import { ConfigMissingPage } from './auth/ConfigMissingPage';
import { LoginPage } from './auth/LoginPage';
import { AppLayout } from './components/layout/AppLayout';
import { envCheck } from './lib/env';
import { ModulePlaceholder } from './modules/placeholder/ModulePlaceholder';
import { MODULES } from './modules/registry';

// 구현된 모듈은 지연 로딩(코드 분할)하여 로그인 화면 번들을 가볍게 유지
const HomePage = lazy(() => import('./modules/home/HomePage').then((m) => ({ default: m.HomePage })));
const TaskDetailPage = lazy(() => import('./modules/collaboration/TaskDetailPage').then((m) => ({ default: m.TaskDetailPage })));
const StudioDetailPage = lazy(() => import('./modules/studio/StudioDetailPage').then((m) => ({ default: m.StudioDetailPage })));
// 업로드 준비는 /publishing, 계정 연결 확인은 /publishing/connections
const SnsConnectionsPage = lazy(() => import('./modules/publishing/SnsConnectionsPage').then((m) => ({ default: m.SnsConnectionsPage })));
const RoomPage = lazy(() => import('./modules/collaboration/RoomPage').then((m) => ({ default: m.RoomPage })));
const AutomationPage = lazy(() => import('./modules/collaboration/AutomationPage').then((m) => ({ default: m.AutomationPage })));

const IMPLEMENTED: Record<string, ComponentType> = {
  overview: lazy(() => import('./modules/overview/OverviewPage').then((m) => ({ default: m.OverviewPage }))),
  collaboration: lazy(() =>
    import('./modules/collaboration/CollaborationPage').then((m) => ({ default: m.CollaborationPage })),
  ),
  'content-studio': lazy(() => import('./modules/studio/StudioListPage').then((m) => ({ default: m.StudioListPage }))),
  publishing: lazy(() => import('./modules/publishing/PublishPage').then((m) => ({ default: m.PublishPage }))),
  settings: lazy(() => import('./modules/settings/SettingsPage').then((m) => ({ default: m.SettingsPage }))),
};

export default function App() {
  // 환경변수 미설정/오설정 시: 인증 시도조차 하지 않고 전체 차단
  if (!envCheck.ok) return <ConfigMissingPage problems={envCheck.problems} fatal={envCheck.fatal} />;

  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            element={
              <AccessGate>
                <AppLayout />
              </AccessGate>
            }
          >
            {MODULES.map((m) => {
              const Page = IMPLEMENTED[m.id];
              const element = Page ? (
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <Page />
                </Suspense>
              ) : (
                <ModulePlaceholder module={m} />
              );
              return <Route key={m.id} path={m.path.slice(1)} element={element} />;
            })}
            <Route
              index
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <HomePage />
                </Suspense>
              }
            />
            <Route
              path="collaboration/room"
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <RoomPage />
                </Suspense>
              }
            />
            <Route
              path="collaboration/automation"
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <AutomationPage />
                </Suspense>
              }
            />
            <Route
              path="publishing/connections"
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <SnsConnectionsPage />
                </Suspense>
              }
            />
            <Route
              path="content-studio/:contentId"
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <StudioDetailPage />
                </Suspense>
              }
            />
            <Route
              path="collaboration/:taskId"
              element={
                <Suspense fallback={<div className="loading">불러오는 중…</div>}>
                  <TaskDetailPage />
                </Suspense>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
