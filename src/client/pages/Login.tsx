import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Globe,
  Inbox,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  User as UserIcon,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { applyPreferences, useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import Logo from '../components/Logo';
import type { AuthUser, PublicConfig } from '../../shared/types';
import '../styles/login.css';

declare global {
  interface Window {
    turnstile?: {
      render: (
        el: HTMLElement,
        options: {
          sitekey: string;
          callback?: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
          theme?: 'light' | 'dark' | 'auto';
        },
      ) => string;
      remove?: (widgetId: string) => void;
      reset?: (widgetId: string) => void;
    };
  }
}

type Mode = 'login' | 'register' | 'twofa';

interface LoginResponse {
  requires_2fa?: boolean;
  challenge_token?: string;
  user?: AuthUser;
  csrf_token?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_LABEL: Record<string, string> = {
  super_admin: 'Super Administrator',
  admin: 'Administrator',
  support_admin: 'Support Administrator',
  domain_admin: 'Domain Administrator',
  read_only: 'Read-only Administrator',
  user: 'Mailbox user',
};

function messageOf(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = String((err as { message?: unknown }).message || '');
    if (msg) return msg;
  }
  return fallback;
}

function TurnstileBox({ siteKey, onToken }: { siteKey: string; onToken: (token: string | null) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef(onToken);
  tokenRef.current = onToken;
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let widgetId: string | undefined;
    const render = () => {
      if (cancelled || !window.turnstile || !containerRef.current) return;
      try {
        widgetId = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          callback: (token) => tokenRef.current(token),
          'expired-callback': () => tokenRef.current(null),
          'error-callback': () => tokenRef.current(null),
          theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        });
      } catch {
        setLoadError(true);
      }
    };
    if (window.turnstile) {
      render();
    } else {
      let script = document.querySelector<HTMLScriptElement>('script[data-am-turnstile]');
      const onLoad = () => render();
      const onError = () => {
        if (!cancelled) setLoadError(true);
      };
      if (!script) {
        script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.dataset.amTurnstile = '1';
        script.addEventListener('load', onLoad);
        script.addEventListener('error', onError);
        document.head.appendChild(script);
      } else {
        script.addEventListener('load', onLoad);
        script.addEventListener('error', onError);
      }
    }
    return () => {
      cancelled = true;
      tokenRef.current(null);
      if (widgetId && window.turnstile?.remove) {
        try {
          window.turnstile.remove(widgetId);
        } catch {
          // ignore
        }
      }
    };
  }, [siteKey]);

  if (loadError) {
    return <div className="login-turnstile-error">The bot check could not load. Refresh the page and try again.</div>;
  }
  return <div ref={containerRef} className="login-turnstile" />;
}

export default function Login() {
  const { user, loading, refresh } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const fromState = (location.state as { from?: string } | null)?.from;
  const destination = fromState && fromState.startsWith('/') && !fromState.startsWith('//') ? fromState : '/mail';

  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configError, setConfigError] = useState('');
  const [configLoading, setConfigLoading] = useState(true);
  const [mode, setMode] = useState<Mode>('login');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [demoBusy, setDemoBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const turnstileEnabled = Boolean(config?.turnstile_enabled && config.turnstile_site_key);

  const loadConfig = useCallback(async () => {
    setConfigLoading(true);
    setConfigError('');
    try {
      const cfg = await api<PublicConfig>('/api/public/config');
      setConfig(cfg);
      if (cfg.needs_setup) setMode('register');
      applyPreferences({
        theme: cfg.default_theme,
        accent: cfg.default_accent,
        background: 'default',
        density: 'default',
      });
    } catch (err) {
      setConfigError(messageOf(err, 'Could not reach the AeroMail server. Check your connection and try again.'));
    } finally {
      setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    document.title = mode === 'register' ? 'Create account · AeroMail' : 'Sign in · AeroMail';
  }, [mode]);

  function resetTurnstile() {
    setTurnstileToken(null);
    setTurnstileKey((k) => k + 1);
  }

  if (!loading && user && mode !== 'twofa') {
    return <Navigate to={destination} replace />;
  }

  function switchMode(next: Mode) {
    setMode(next);
    setError('');
    setNotice('');
    setPassword('');
    setConfirmPassword('');
    setCode('');
    setChallenge(null);
    resetTurnstile();
  }

  function validateLoginFields(): string | null {
    if (!email.trim()) return 'Enter your email address.';
    if (!EMAIL_RE.test(email.trim())) return 'Enter a valid email address.';
    if (!password) return 'Enter your password.';
    if (turnstileEnabled && !turnstileToken) return 'Please complete the bot check.';
    return null;
  }

  async function loginWith(emailValue: string, passwordValue: string) {
    if (submitting) return;
    setError('');
    setNotice('');
    if (!emailValue.trim() || !EMAIL_RE.test(emailValue.trim())) {
      setError('Enter a valid email address.');
      return;
    }
    if (!passwordValue) {
      setError('Enter your password.');
      return;
    }
    if (turnstileEnabled && !turnstileToken) {
      setError('Please complete the bot check.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body: { email: emailValue.trim().toLowerCase(), password: passwordValue, turnstile_token: turnstileToken },
      });
      if (res.requires_2fa && res.challenge_token) {
        setChallenge(res.challenge_token);
        setCode('');
        setMode('twofa');
        setError('');
        resetTurnstile();
        return;
      }
      const me = await refresh();
      if (!me) {
        setError('You signed in, but your profile could not be loaded. Please try again.');
        resetTurnstile();
        return;
      }
      toast.success(`Welcome back, ${me.display_name.split(' ')[0] || me.display_name}!`);
      navigate(destination, { replace: true });
    } catch (err) {
      setError(messageOf(err, 'Sign in failed. Please try again.'));
      resetTurnstile();
    } finally {
      setSubmitting(false);
      setDemoBusy('');
    }
  }

  async function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    const problem = validateLoginFields();
    if (problem) {
      setError(problem);
      return;
    }
    await loginWith(email, password);
  }

  async function handleRegisterSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!displayName.trim()) {
      setError('Enter your name.');
      return;
    }
    if (!EMAIL_RE.test(email.trim())) {
      setError('Enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setError('Your password must be at least 8 characters long.');
      return;
    }
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      setError('Your password must include at least one letter and one number.');
      return;
    }
    if (password !== confirmPassword) {
      setError('The passwords do not match.');
      return;
    }
    if (turnstileEnabled && !turnstileToken) {
      setError('Please complete the bot check.');
      return;
    }
    setSubmitting(true);
    try {
      await api('/api/auth/register', {
        method: 'POST',
        body: {
          display_name: displayName.trim(),
          email: email.trim().toLowerCase(),
          password,
          turnstile_token: turnstileToken,
        },
      });
      const me = await refresh();
      if (!me) {
        setError('Your account was created, but your profile could not be loaded. Please sign in.');
        switchMode('login');
        return;
      }
      toast.success(me.role === 'super_admin' ? 'Administrator account created. Welcome to AeroMail!' : 'Account created. Welcome to AeroMail!');
      navigate(destination, { replace: true });
    } catch (err) {
      setError(messageOf(err, 'Could not create your account. Please try again.'));
      resetTurnstile();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleTwoFactorSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    const cleaned = code.replace(/\s+/g, '');
    if (!challenge) {
      setMode('login');
      setError('Your verification session expired. Please sign in again.');
      return;
    }
    if (!/^\d{6}$/.test(cleaned)) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setSubmitting(true);
    try {
      await api('/api/auth/login/2fa', { method: 'POST', body: { challenge_token: challenge, code: cleaned } });
      const me = await refresh();
      if (!me) {
        setError('You signed in, but your profile could not be loaded. Please try again.');
        return;
      }
      toast.success('Verification complete. Welcome back!');
      navigate(destination, { replace: true });
    } catch (err) {
      const msg = messageOf(err, 'Verification failed. Please try again.');
      setError(msg);
      if (/expired|sign in again/i.test(msg)) {
        setChallenge(null);
        setMode('login');
        setNotice(msg);
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDemoLogin(demoEmail: string, demoPassword: string) {
    if (submitting) return;
    setError('');
    setNotice('');
    setEmail(demoEmail);
    setPassword(demoPassword);
    setDemoBusy(demoEmail);
    if (turnstileEnabled && !turnstileToken) {
      setDemoBusy('');
      setError('Complete the bot check, then select a demo account again.');
      return;
    }
    await loginWith(demoEmail, demoPassword);
  }

  const isSetup = Boolean(config?.needs_setup);
  const showRegisterToggle = Boolean(config?.allow_registration && !isSetup);
  const title = mode === 'twofa' ? 'Two-step verification' : mode === 'register' ? (isSetup ? 'Set up AeroMail' : 'Create your account') : 'Sign in';
  const subtitle =
    mode === 'twofa'
      ? 'Enter the 6-digit code from your authenticator app to finish signing in.'
      : mode === 'register'
        ? isSetup
          ? 'Create the first account. It becomes the Super Administrator and owns this platform.'
          : 'Use your hosted email address to create your mailbox.'
        : 'Use your AeroMail address and password.';

  return (
    <div className="login-page">
      <div className="login-shell">
        <section className="login-hero" aria-label="About AeroMail">
          <div className="login-hero-top">
            <Logo size={40} />
            <span className="login-hero-badge">Self-hosted on Cloudflare</span>
          </div>
          <div className="login-hero-copy">
            <h1>Email that feels like home.</h1>
            <p>
              A complete, private mail workspace for your domains. Fast, calm, and built for teams that care where their
              data lives.
            </p>
          </div>

          <div className="login-hero-preview" aria-hidden="true">
            <div className="login-preview-top">
              <span className="login-preview-dot" />
              <span className="login-preview-pill">Inbox</span>
              <span className="login-preview-pill">Promotions</span>
              <span className="login-preview-pill">Social</span>
              <span className="login-preview-pill">Updates</span>
            </div>
            <div className="login-preview-row unread">
              <span className="login-preview-avatar" />
              <span className="login-preview-bars">
                <i style={{ width: '34%' }} />
                <i style={{ width: '68%' }} />
              </span>
              <span className="login-preview-new">New</span>
            </div>
            <div className="login-preview-row">
              <span className="login-preview-avatar alt" />
              <span className="login-preview-bars">
                <i style={{ width: '28%' }} />
                <i style={{ width: '74%' }} />
              </span>
            </div>
            <div className="login-preview-row">
              <span className="login-preview-avatar third" />
              <span className="login-preview-bars">
                <i style={{ width: '42%' }} />
                <i style={{ width: '58%' }} />
              </span>
            </div>
            <div className="login-preview-compose">
              <span className="login-preview-pencil" />
              Compose
            </div>
          </div>

          <ul className="login-hero-features">
            <li>
              <span className="login-feature-icon" aria-hidden="true">
                <Inbox size={18} />
              </span>
              <div>
                <strong>Everything you expect from mail</strong>
                <span>Threads, labels, snooze, scheduled send, drafts, search, and contacts.</span>
              </div>
            </li>
            <li>
              <span className="login-feature-icon" aria-hidden="true">
                <ShieldCheck size={18} />
              </span>
              <div>
                <strong>Private by design</strong>
                <span>Administrators see delivery metadata only. Audited content access needs a written reason.</span>
              </div>
            </li>
            <li>
              <span className="login-feature-icon" aria-hidden="true">
                <Globe size={18} />
              </span>
              <div>
                <strong>Bring your own domains</strong>
                <span>MX, SPF, DKIM, and DMARC checks with multi-domain and multi-user support.</span>
              </div>
            </li>
          </ul>
        </section>

        <section className="login-panel" aria-label="Sign in">
          <div className="login-card">
            <div className="login-card-brand">
              <Logo size={30} />
            </div>

            {config?.maintenance_mode && (
              <div className="login-banner login-banner-warn" role="status">
                <Lock size={17} aria-hidden="true" />
                <div>
                  <strong>AeroMail is in maintenance mode.</strong>
                  <span>{config.maintenance_message} Only administrators can sign in right now.</span>
                </div>
              </div>
            )}

            {configError && (
              <div className="login-banner login-banner-error" role="alert">
                <div>
                  <strong>Cannot reach AeroMail</strong>
                  <span>{configError}</span>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadConfig()}>
                  Try again
                </button>
              </div>
            )}

            {isSetup && mode === 'register' && (
              <div className="login-banner login-banner-info" role="status">
                <KeyRound size={17} aria-hidden="true" />
                <div>
                  <strong>First-time setup</strong>
                  <span>The first account becomes the Super Administrator. You can add users and domains after signing in.</span>
                </div>
              </div>
            )}

            {notice && (
              <div className="login-banner login-banner-info" role="status">
                <div>
                  <span>{notice}</span>
                </div>
              </div>
            )}

            <div className="login-heading">
              {mode === 'twofa' && (
                <button
                  type="button"
                  className="login-back-btn"
                  onClick={() => switchMode('login')}
                  disabled={submitting}
                >
                  <ArrowLeft size={15} /> Use a different account
                </button>
              )}
              <h2>{title}</h2>
              <p>{subtitle}</p>
            </div>

            {error && (
              <div className="login-error" role="alert">
                {error}
              </div>
            )}

            {mode === 'login' && (
              <form className="login-form" onSubmit={handleLoginSubmit} noValidate>
                <label className="login-field">
                  <span className="login-field-label">Email address</span>
                  <span className="login-input-wrap">
                    <Mail size={17} aria-hidden="true" />
                    <input
                      type="email"
                      name="email"
                      autoComplete="username"
                      autoFocus
                      placeholder="you@yourdomain.com"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        setError('');
                      }}
                    />
                  </span>
                </label>
                <label className="login-field">
                  <span className="login-field-label">Password</span>
                  <span className="login-input-wrap">
                    <Lock size={17} aria-hidden="true" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      autoComplete="current-password"
                      placeholder="Enter your password"
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        setError('');
                      }}
                    />
                    <button
                      type="button"
                      className="login-eye"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      title={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </span>
                </label>

                {turnstileEnabled && config?.turnstile_site_key && (
                  <TurnstileBox key={turnstileKey} siteKey={config.turnstile_site_key} onToken={setTurnstileToken} />
                )}

                <button type="submit" className="btn btn-primary btn-lg login-submit" disabled={submitting || !config}>
                  {submitting ? <span className="login-spinner" aria-hidden="true" /> : null}
                  {submitting ? 'Signing in…' : 'Sign in'}
                  {!submitting && <ArrowRight size={17} aria-hidden="true" />}
                </button>

                {showRegisterToggle && (
                  <p className="login-switch">
                    New to AeroMail?{' '}
                    <button type="button" className="login-link" onClick={() => switchMode('register')}>
                      Create an account
                    </button>
                  </p>
                )}
              </form>
            )}

            {mode === 'register' && (
              <form className="login-form" onSubmit={handleRegisterSubmit} noValidate>
                <label className="login-field">
                  <span className="login-field-label">Full name</span>
                  <span className="login-input-wrap">
                    <UserIcon size={17} aria-hidden="true" />
                    <input
                      type="text"
                      name="name"
                      autoComplete="name"
                      autoFocus
                      maxLength={80}
                      placeholder="Your name"
                      value={displayName}
                      onChange={(e) => {
                        setDisplayName(e.target.value);
                        setError('');
                      }}
                    />
                  </span>
                </label>
                <label className="login-field">
                  <span className="login-field-label">Email address</span>
                  <span className="login-input-wrap">
                    <Mail size={17} aria-hidden="true" />
                    <input
                      type="email"
                      name="email"
                      autoComplete="username"
                      placeholder={isSetup ? 'admin@yourdomain.com' : 'you@yourdomain.com'}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        setError('');
                      }}
                    />
                  </span>
                </label>
                <div className="login-field-row">
                  <label className="login-field">
                    <span className="login-field-label">Password</span>
                    <span className="login-input-wrap">
                      <Lock size={17} aria-hidden="true" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        name="new-password"
                        autoComplete="new-password"
                        placeholder="At least 8 characters"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          setError('');
                        }}
                      />
                      <button
                        type="button"
                        className="login-eye"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        title={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((v) => !v)}
                      >
                        {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </span>
                  </label>
                  <label className="login-field">
                    <span className="login-field-label">Confirm password</span>
                    <span className="login-input-wrap">
                      <Check size={17} aria-hidden="true" />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        name="confirm-password"
                        autoComplete="new-password"
                        placeholder="Repeat password"
                        value={confirmPassword}
                        onChange={(e) => {
                          setConfirmPassword(e.target.value);
                          setError('');
                        }}
                      />
                    </span>
                  </label>
                </div>
                <p className="login-hint">Use 8 or more characters with at least one letter and one number.</p>

                {turnstileEnabled && config?.turnstile_site_key && (
                  <TurnstileBox key={turnstileKey} siteKey={config.turnstile_site_key} onToken={setTurnstileToken} />
                )}

                <button type="submit" className="btn btn-primary btn-lg login-submit" disabled={submitting || !config}>
                  {submitting ? <span className="login-spinner" aria-hidden="true" /> : null}
                  {submitting ? 'Creating account…' : isSetup ? 'Create administrator account' : 'Create account'}
                  {!submitting && <ArrowRight size={17} aria-hidden="true" />}
                </button>

                {!isSetup && (
                  <p className="login-switch">
                    Already have an account?{' '}
                    <button type="button" className="login-link" onClick={() => switchMode('login')}>
                      Sign in
                    </button>
                  </p>
                )}
              </form>
            )}

            {mode === 'twofa' && (
              <form className="login-form" onSubmit={handleTwoFactorSubmit} noValidate>
                <div className="login-twofa-icon" aria-hidden="true">
                  <KeyRound size={26} />
                </div>
                <label className="login-field">
                  <span className="login-field-label">Verification code</span>
                  <span className="login-input-wrap login-code-wrap">
                    <input
                      type="text"
                      name="code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      autoFocus
                      maxLength={7}
                      placeholder="000000"
                      aria-label="6-digit verification code"
                      value={code}
                      onChange={(e) => {
                        setCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7));
                        setError('');
                      }}
                    />
                  </span>
                </label>
                <button type="submit" className="btn btn-primary btn-lg login-submit" disabled={submitting}>
                  {submitting ? <span className="login-spinner" aria-hidden="true" /> : null}
                  {submitting ? 'Verifying…' : 'Verify and sign in'}
                  {!submitting && <ArrowRight size={17} aria-hidden="true" />}
                </button>
                <p className="login-switch">
                  Lost access to your authenticator?{' '}
                  <button type="button" className="login-link" onClick={() => switchMode('login')}>
                    Sign in with a different account
                  </button>
                </p>
              </form>
            )}
          </div>

          {config?.demo_mode && config.demo_accounts.length > 0 && mode !== 'twofa' && (
            <div className="login-demo">
              <div className="login-demo-head">
                <div>
                  <strong>Demo workspace</strong>
                  <span>One click signs you in as a seeded account.</span>
                </div>
                <span className="login-demo-tag">DEMO</span>
              </div>
              <div className="login-demo-grid">
                {config.demo_accounts.map((acc) => (
                  <button
                    key={acc.email}
                    type="button"
                    className="login-demo-btn"
                    disabled={submitting || !config}
                    onClick={() => void handleDemoLogin(acc.email, acc.password)}
                  >
                    <span className="login-demo-avatar" aria-hidden="true">
                      {acc.role === 'user' ? <Mail size={16} /> : acc.role === 'super_admin' ? <ShieldCheck size={16} /> : acc.role === 'domain_admin' ? <Globe size={16} /> : <Users size={16} />}
                    </span>
                    <span className="login-demo-text">
                      <strong className="truncate">{demoBusy === acc.email ? 'Signing in…' : ROLE_LABEL[acc.role] || acc.label}</strong>
                      <span className="truncate">{acc.email}</span>
                    </span>
                    <ArrowRight size={15} className="login-demo-arrow" aria-hidden="true" />
                  </button>
                ))}
              </div>
              <p className="login-demo-note">The demo password is filled in automatically. Data resets when you reset local storage.</p>
            </div>
          )}

          <footer className="login-footer">
            <span>{config?.platform_name || 'AeroMail'} v{config?.version || '1.0.0'}</span>
            <span>Private, self-hosted email for your domains.</span>
          </footer>
        </section>
      </div>
    </div>
  );
}
