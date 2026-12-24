import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth';
import Logo from './components/Logo';
import Login from './pages/Login';
import Settings from './pages/Settings';
import AdminApp from './admin/AdminApp';
import MailApp from './mail/MailApp';

function Splash() {
  return (
    <div className="app-splash">
      <Logo size={42} />
      <span className="app-splash-spinner" aria-label="Loading" />
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <Splash />;
  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/" element={<Navigate to="/mail" replace />} />
      <Route
        path="/mail/*"
        element={
          <RequireAuth>
            <MailApp />
          </RequireAuth>
        }
      />
      <Route
        path="/settings"
        element={
          <RequireAuth>
            <Settings />
          </RequireAuth>
        }
      />
      <Route path="/admin/*" element={<AdminApp />} />
      <Route path="*" element={<Navigate to="/mail" replace />} />
    </Routes>
  );
}
