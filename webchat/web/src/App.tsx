import { useAuth } from './auth/AuthProvider';
import { AuthPage } from './components/AuthPage';
import { ChatPage } from './components/ChatPage';
import { Brand } from './components/Brand';

export default function App() {
  const { status } = useAuth();
  if (status === 'loading') return <main className="session-loading" aria-live="polite"><Brand /><span className="spinner" /><p>Đang mở cuộc trò chuyện của bạn…</p></main>;
  return status === 'authenticated' ? <ChatPage /> : <AuthPage />;
}
