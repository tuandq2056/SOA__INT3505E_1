import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { ApiError } from '../lib/api';
import { Brand } from './Brand';
import { Icon } from './Icon';

type FieldErrors = { username?: string; display_name?: string; password?: string; confirmation?: string };

function ConversationIllustration() {
  return <section className="auth-story" aria-label="Cùng nhau, gần hơn">
    <div className="story-orbit orbit-one" /><div className="story-orbit orbit-two" />
    <div className="story-heading"><span className="eyebrow">ÍT KHOẢNG CÁCH HƠN. NHIỀU KẾT NỐI HƠN.</span><h2>Mỗi cuộc trò chuyện,<br />một chút gần nhau.</h2><p>Từ một lời chào đến những câu chuyện dài.<br />Một không gian dành riêng cho bạn và mọi người.</p></div>
    <div className="conversation-art" aria-hidden="true">
      <div className="art-spark spark-one">✳</div><div className="art-spark spark-two">✧</div>
      <div className="art-avatar avatar-lam">L<span>✦</span></div>
      <div className="art-message art-message-in"><span className="art-sender">Lâm</span><p>Cuối tuần này cà phê nhé? ☕</p><span className="art-time">09:41</span></div>
      <div className="art-message art-message-out"><p>Chốt luôn! Lâu rồi chưa gặp bạn 😊</p><span className="art-time">09:42 <Icon name="doubleCheck" size={17} /></span></div>
      <div className="art-avatar avatar-long">T</div>
      <div className="art-message art-message-small"><span className="typing"><i /><i /><i /></span></div>
      <div className="floating-plane"><Icon name="plane" size={38} /></div>
      <span className="connection-line line-one" /><span className="connection-line line-two" />
    </div>
    <div className="story-bottom"><span className="story-bottom-icon"><Icon name="chat" size={21} /></span><div><strong>Bắt đầu bằng một lời chào.</strong><span>Những kết nối ý nghĩa bắt đầu từ điều giản đơn.</span></div></div>
  </section>;
}

export function AuthPage() {
  const { login, register, sessionMessage } = useAuth();
  const [isRegister, setIsRegister] = useState(window.location.hash === '#/register');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const usernameRef = useRef<HTMLInputElement>(null);
  const displayNameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmationRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onHash = () => {
      setIsRegister(window.location.hash === '#/register');
      setErrors({}); setError(''); setPassword(''); setConfirmation(''); setShowPassword(false);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const nextErrors: FieldErrors = {};
    const normalizedUsername = username.trim();
    const normalizedDisplayName = displayName.trim();
    if (!normalizedUsername) nextErrors.username = 'Vui lòng nhập tên đăng nhập.';
    else if (isRegister && !/^[A-Za-z0-9_]{3,32}$/.test(normalizedUsername)) nextErrors.username = 'Dùng 3–32 ký tự chữ, số hoặc dấu gạch dưới (_).';
    else if (!isRegister && [...normalizedUsername].length > 128) nextErrors.username = 'Tên đăng nhập tối đa 128 ký tự.';
    if (isRegister && normalizedDisplayName && [...normalizedDisplayName].length > 64) nextErrors.display_name = 'Tên hiển thị tối đa 64 ký tự.';
    const passwordLength = [...password].length;
    if (!passwordLength) nextErrors.password = 'Vui lòng nhập mật khẩu.';
    else if (passwordLength > 128 || (isRegister && passwordLength < 8)) nextErrors.password = isRegister ? 'Mật khẩu cần có 8–128 ký tự.' : 'Mật khẩu tối đa 128 ký tự.';
    if (isRegister && confirmation !== password) nextErrors.confirmation = 'Mật khẩu nhập lại chưa khớp.';
    setErrors(nextErrors); setError('');
    if (Object.keys(nextErrors).length) {
      (nextErrors.username ? usernameRef : nextErrors.display_name ? displayNameRef : nextErrors.password ? passwordRef : confirmationRef).current?.focus();
      return;
    }
    setBusy(true);
    try {
      await (isRegister
        ? register(normalizedDisplayName
          ? { username: normalizedUsername, password, display_name: normalizedDisplayName }
          : { username: normalizedUsername, password })
        : login({ username: normalizedUsername, password }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Có lỗi xảy ra. Vui lòng thử lại.');
      if (cause instanceof ApiError && cause.fields) {
        const fieldErrors: FieldErrors = {};
        for (const field of cause.fields) {
          if (field.field === 'username') fieldErrors.username = 'Vui lòng kiểm tra lại tên đăng nhập.';
          if (field.field === 'display_name') fieldErrors.display_name = 'Tên hiển thị không hợp lệ (1–64 ký tự).';
          if (field.field === 'password') fieldErrors.password = 'Vui lòng kiểm tra lại mật khẩu.';
        }
        setErrors(fieldErrors);
      }
    } finally { setBusy(false); }
  }

  return <div className="auth-page">
    <header className="auth-header"><Brand /><span className="header-tagline">Cùng nhau, gần hơn.</span></header>
    <main className="auth-main">
      <section className="auth-form-side" aria-labelledby="auth-heading">
        <div className="auth-form-inner">
          {isRegister && <>
            <span className="welcome-icon"><Icon name="sparkles" size={32} /></span>
            <span className="eyebrow form-eyebrow">KHÔNG GIAN TRÒ CHUYỆN CỦA BẠN</span>
          </>}
          <h1 id="auth-heading">{isRegister ? 'Một khởi đầu mới.' : 'Rất vui được gặp lại.'}</h1>
          {isRegister && <p className="auth-description">Tạo tài khoản và bắt đầu câu chuyện của bạn.</p>}
          <div className="auth-tabs" role="navigation" aria-label="Tài khoản">
            <a href="#/login" className={!isRegister ? 'active' : ''} aria-current={!isRegister ? 'page' : undefined} onClick={event => { if (busy) event.preventDefault(); }}>Đăng nhập</a>
            <a href="#/register" className={isRegister ? 'active' : ''} aria-current={isRegister ? 'page' : undefined} onClick={event => { if (busy) event.preventDefault(); }}>Đăng ký</a>
          </div>
          {sessionMessage && <div className="notice" role="status"><Icon name="info" size={20} /><span>{sessionMessage}</span></div>}
          {error && <div className="notice error-notice" role="alert"><Icon name="alert" size={20} /><span>{error}</span></div>}
          <form onSubmit={submit} noValidate aria-busy={busy}>
            <div className="form-field">
              <label htmlFor="username">Tên đăng nhập</label>
              <div className={`input-wrap ${errors.username ? 'input-invalid' : ''}`}><Icon name="user" size={20} /><input ref={usernameRef} id="username" name="username" placeholder={isRegister ? 'Chọn tên đăng nhập của bạn' : 'Nhập tên đăng nhập'} autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={event => setUsername(event.target.value)} disabled={busy} aria-invalid={!!errors.username} aria-describedby={errors.username ? 'username-error' : isRegister ? 'username-hint' : undefined} /></div>
              {errors.username ? <p id="username-error" className="field-error">{errors.username}</p> : isRegister && <p id="username-hint" className="field-hint">3–32 ký tự: chữ, số hoặc dấu gạch dưới.</p>}
            </div>
            {isRegister && <div className="form-field">
              <label htmlFor="display_name">Tên hiển thị (không bắt buộc)</label>
              <div className={`input-wrap ${errors.display_name ? 'input-invalid' : ''}`}><Icon name="sparkles" size={20} /><input ref={displayNameRef} id="display_name" name="display_name" placeholder="Tên bạn muốn mọi người nhìn thấy" maxLength={64} value={displayName} onChange={event => setDisplayName(event.target.value)} disabled={busy} aria-invalid={!!errors.display_name} aria-describedby={errors.display_name ? 'display-name-error' : 'display-name-hint'} /></div>
              {errors.display_name ? <p id="display-name-error" className="field-error">{errors.display_name}</p> : <p id="display-name-hint" className="field-hint">Có thể trùng với người khác và đổi bất cứ lúc nào.</p>}
            </div>}
            <div className="form-field">
              <label htmlFor="password">Mật khẩu</label>
              <div className={`input-wrap ${errors.password ? 'input-invalid' : ''}`}><Icon name="lock" size={20} /><input ref={passwordRef} id="password" name="password" type={showPassword ? 'text' : 'password'} placeholder={isRegister ? 'Tạo mật khẩu (ít nhất 8 ký tự)' : 'Nhập mật khẩu'} autoComplete={isRegister ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} disabled={busy} aria-invalid={!!errors.password} aria-describedby={errors.password ? 'password-error' : undefined} /><button type="button" className="icon-button password-toggle" aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)} disabled={busy}><Icon name={showPassword ? 'eyeOff' : 'eye'} size={20} /></button></div>
              {errors.password && <p id="password-error" className="field-error">{errors.password}</p>}
            </div>
            {isRegister && <div className="form-field"><label htmlFor="confirmation">Nhập lại mật khẩu</label><div className={`input-wrap ${errors.confirmation ? 'input-invalid' : ''}`}><Icon name="lock" size={20} /><input ref={confirmationRef} id="confirmation" name="confirmation" type={showPassword ? 'text' : 'password'} placeholder="Nhập lại mật khẩu của bạn" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={busy} aria-invalid={!!errors.confirmation} aria-describedby={errors.confirmation ? 'confirmation-error' : undefined} /></div>{errors.confirmation && <p id="confirmation-error" className="field-error">{errors.confirmation}</p>}</div>}
            <button className="primary-button auth-submit" type="submit" disabled={busy}>{busy ? <><span className="spinner" />{isRegister ? 'Đang tạo tài khoản…' : 'Đang đăng nhập…'}</> : isRegister ? 'Tạo tài khoản' : 'Đăng nhập'}</button>
          </form>
          <p className="auth-switch">{isRegister ? 'Bạn đã có tài khoản?' : 'Bạn mới đến WebChat?'} <a href={isRegister ? '#/login' : '#/register'} onClick={event => { if (busy) event.preventDefault(); }}>{isRegister ? 'Đăng nhập' : 'Tạo tài khoản'}</a></p>
          {isRegister && <div className="auth-reassurance"><Icon name="shield" size={17} /><span>Cuộc trò chuyện của bạn, không gian của bạn.</span></div>}
        </div>
      </section>
      <ConversationIllustration />
    </main>
    <footer className="auth-footer"><span>© {new Date().getFullYear()} WebChat</span><span>Một lời chào. Vạn kết nối.</span><span>Được tạo để kết nối <span className="footer-spark">✦</span></span></footer>
  </div>;
}
