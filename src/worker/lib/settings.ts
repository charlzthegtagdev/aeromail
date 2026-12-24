import type { Bindings } from '../env';
import { APP_VERSION } from '../env';
import {
  ACCENT_COLORS,
  BACKGROUND_THEMES,
  DEFAULT_PREFERENCES,
  INBOX_CATEGORIES,
  LANGUAGE_OPTIONS,
  RIGHT_APP_META,
  type DemoAccount,
  type InboxCategory,
  type PublicConfig,
  type RightApp,
  type SystemSettings,
  type UserPreferences,
} from '../../shared/types';
import { nowIso, safeJsonParse } from './http';

export const DEMO_ACCOUNTS: DemoAccount[] = [
  { label: 'Mailbox demo', email: 'demo@aeromail.app', password: 'Demo1234!', role: 'user' },
  { label: 'Super Administrator', email: 'admin@aeromail.app', password: 'Admin123!', role: 'super_admin' },
  { label: 'Domain Administrator', email: 'dana@aeromail.app', password: 'Demo1234!', role: 'domain_admin' },
  { label: 'Support Administrator', email: 'sam@aeromail.app', password: 'Demo1234!', role: 'support_admin' },
];

export const DEFAULT_SETTINGS: SystemSettings = {
  platform_name: 'AeroMail',
  tagline: 'Private email for your domains',
  logo_url: '',
  default_theme: 'light',
  default_accent: 'blue',
  allow_registration: true,
  default_role: 'user',
  max_attachment_mb: 25,
  max_recipients: 50,
  default_storage_quota_mb: 5120,
  default_daily_send_limit: 200,
  maintenance_mode: false,
  maintenance_message: 'AeroMail is being upgraded. Please try again shortly.',
  session_ttl_hours: 168,
  password_min_length: 10,
  max_login_attempts: 8,
  turnstile_enabled: false,
  email_provider: 'capture',
  provider_from_name: 'AeroMail',
  mx_host: 'mx.aeromail.app',
  spf_include: '_spf.aeromail.app',
  spam_threshold: 5,
  api_base_url: '',
  footer_text: 'AeroMail — private, self-hosted email.',
};

const SETTINGS_CACHE_KEY = 'config:system:v1';

function envDefaults(env: Bindings): SystemSettings {
  return {
    ...DEFAULT_SETTINGS,
    email_provider:
      env.EMAIL_PROVIDER === 'resend' || env.EMAIL_PROVIDER === 'postmark' || env.EMAIL_PROVIDER === 'smtp_bridge' || env.EMAIL_PROVIDER === 'capture'
        ? env.EMAIL_PROVIDER
        : DEFAULT_SETTINGS.email_provider,
    provider_from_name: env.APP_NAME || DEFAULT_SETTINGS.provider_from_name,
    mx_host: env.MAIL_HOSTNAME || DEFAULT_SETTINGS.mx_host,
    spf_include: env.SPF_INCLUDE || DEFAULT_SETTINGS.spf_include,
    api_base_url: env.APP_URL || DEFAULT_SETTINGS.api_base_url,
  };
}

function coerceSetting(key: keyof SystemSettings, value: unknown, fallback: SystemSettings): unknown {
  const base = fallback[key];
  if (typeof base === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return base;
  }
  if (typeof base === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : base;
  }
  if (typeof value === 'string') return value;
  return base;
}

export function sanitizeSettings(input: Partial<Record<keyof SystemSettings, unknown>>, fallback: SystemSettings): SystemSettings {
  const out: SystemSettings = { ...fallback };
  for (const key of Object.keys(fallback) as (keyof SystemSettings)[]) {
    if (input[key] !== undefined) {
      (out as unknown as Record<string, unknown>)[key] = coerceSetting(key, input[key], fallback);
    }
  }
  // Bounds
  out.platform_name = (out.platform_name || 'AeroMail').slice(0, 60);
  out.tagline = (out.tagline || '').slice(0, 120);
  out.logo_url = (out.logo_url || '').slice(0, 500);
  if (!['light', 'dark', 'system'].includes(out.default_theme)) out.default_theme = 'light';
  if (!ACCENT_COLORS.some((a) => a.id === out.default_accent)) out.default_accent = 'blue';
  if (!['super_admin', 'admin', 'support_admin', 'domain_admin', 'read_only', 'user'].includes(out.default_role)) {
    out.default_role = 'user';
  }
  out.max_attachment_mb = Math.min(50, Math.max(1, out.max_attachment_mb));
  out.max_recipients = Math.min(200, Math.max(1, out.max_recipients));
  out.default_storage_quota_mb = Math.min(1048576, Math.max(64, out.default_storage_quota_mb));
  out.default_daily_send_limit = Math.min(100000, Math.max(1, out.default_daily_send_limit));
  out.session_ttl_hours = Math.min(2160, Math.max(1, out.session_ttl_hours));
  out.password_min_length = Math.min(128, Math.max(8, out.password_min_length));
  out.max_login_attempts = Math.min(100, Math.max(3, out.max_login_attempts));
  out.spam_threshold = Math.min(20, Math.max(1, out.spam_threshold));
  if (!['capture', 'resend', 'postmark', 'smtp_bridge'].includes(out.email_provider)) out.email_provider = 'capture';
  out.mx_host = (out.mx_host || 'mx.aeromail.app').slice(0, 255);
  out.spf_include = (out.spf_include || '_spf.aeromail.app').slice(0, 255);
  out.provider_from_name = (out.provider_from_name || 'AeroMail').slice(0, 80);
  out.maintenance_message = (out.maintenance_message || '').slice(0, 500);
  out.api_base_url = (out.api_base_url || '').slice(0, 300);
  out.footer_text = (out.footer_text || '').slice(0, 200);
  return out;
}

export async function loadSettings(env: Bindings, fresh = false): Promise<SystemSettings> {
  const defaults = envDefaults(env);
  if (!fresh) {
    try {
      const cached = await env.KV.get(SETTINGS_CACHE_KEY, 'json');
      if (cached && typeof cached === 'object') {
        return sanitizeSettings(cached as Partial<SystemSettings>, defaults);
      }
    } catch (err) {
      console.error('settings cache read failed', err);
    }
  }
  let stored: Partial<Record<keyof SystemSettings, unknown>> = {};
  try {
    const rows = await env.DB.prepare(`SELECT key, value FROM system_settings`).all<{ key: string; value: string }>();
    for (const row of rows.results) {
      stored = { ...stored, [row.key]: safeJsonParse<unknown>(row.value, row.value) };
    }
  } catch (err) {
    console.error('settings read failed', err);
  }
  const settings = sanitizeSettings(stored, defaults);
  try {
    await env.KV.put(SETTINGS_CACHE_KEY, JSON.stringify(settings), { expirationTtl: 60 });
  } catch (err) {
    console.error('settings cache write failed', err);
  }
  return settings;
}

export async function saveSettings(env: Bindings, next: SystemSettings, updatedBy: string | null): Promise<SystemSettings> {
  const current = await loadSettings(env, true);
  const clean = sanitizeSettings(next, current);
  const now = nowIso();
  const stmts = (Object.keys(clean) as (keyof SystemSettings)[]).map((key) =>
    env.DB.prepare(
      `INSERT INTO system_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).bind(key, JSON.stringify(clean[key]), now, updatedBy),
  );
  await env.DB.batch(stmts);
  await invalidateSettingsCache(env);
  return clean;
}

export async function invalidateSettingsCache(env: Bindings): Promise<void> {
  try {
    await env.KV.delete(SETTINGS_CACHE_KEY);
  } catch (err) {
    console.error('settings cache invalidation failed', err);
  }
}

export async function publicConfig(env: Bindings): Promise<PublicConfig> {
  const settings = await loadSettings(env);
  let userCount = 0;
  try {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
    userCount = Number(row?.n || 0);
  } catch (err) {
    console.error('user count failed', err);
  }
  const demoMode = env.DEMO_MODE === 'true';
  const turnstile = settings.turnstile_enabled && Boolean(env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY);
  return {
    platform_name: settings.platform_name,
    tagline: settings.tagline || DEFAULT_SETTINGS.tagline,
    logo_url: settings.logo_url || null,
    default_theme: settings.default_theme,
    default_accent: settings.default_accent,
    allow_registration: settings.allow_registration || userCount === 0,
    needs_setup: userCount === 0,
    maintenance_mode: settings.maintenance_mode,
    maintenance_message: settings.maintenance_message,
    turnstile_enabled: turnstile,
    turnstile_site_key: turnstile ? env.TURNSTILE_SITE_KEY || null : null,
    max_attachment_mb: settings.max_attachment_mb,
    max_recipients: settings.max_recipients,
    demo_mode: demoMode,
    demo_accounts: demoMode ? DEMO_ACCOUNTS : [],
    version: APP_VERSION,
  };
}

export function normalizePreferences(raw: unknown, languageFallback = 'en'): UserPreferences {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const base = DEFAULT_PREFERENCES;
  const themes = ['light', 'dark', 'system'];
  const densities = ['default', 'compact', 'comfortable'];
  const categoryIds = INBOX_CATEGORIES.map((c) => c.id);
  const appIds = RIGHT_APP_META.map((a) => a.id);
  const languages = LANGUAGE_OPTIONS.map((l) => l.id);

  const cats = Array.isArray(input.inbox_categories)
    ? input.inbox_categories.filter((c): c is InboxCategory => typeof c === 'string' && categoryIds.includes(c as InboxCategory))
    : base.inbox_categories;
  const inboxCategories: InboxCategory[] = cats.includes('primary') ? [...new Set(cats)] : ['primary', ...new Set(cats)];

  const apps = Array.isArray(input.right_sidebar_apps)
    ? input.right_sidebar_apps.filter((a): a is RightApp => typeof a === 'string' && appIds.includes(a as RightApp))
    : base.right_sidebar_apps;

  const notificationsRaw = (input.notifications && typeof input.notifications === 'object' ? input.notifications : {}) as Record<string, unknown>;

  return {
    theme: typeof input.theme === 'string' && themes.includes(input.theme) ? (input.theme as UserPreferences['theme']) : base.theme,
    accent: typeof input.accent === 'string' && ACCENT_COLORS.some((a) => a.id === input.accent) ? input.accent : base.accent,
    background: typeof input.background === 'string' && BACKGROUND_THEMES.some((b) => b.id === input.background) ? input.background : base.background,
    density: typeof input.density === 'string' && densities.includes(input.density) ? (input.density as UserPreferences['density']) : base.density,
    language:
      typeof input.language === 'string' && languages.includes(input.language)
        ? input.language
        : languages.includes(languageFallback)
          ? languageFallback
          : base.language,
    inbox_categories: inboxCategories,
    right_sidebar_apps: Array.from(new Set(apps)),
    notifications: {
      desktop: notificationsRaw.desktop === undefined ? base.notifications.desktop : Boolean(notificationsRaw.desktop),
      new_mail: notificationsRaw.new_mail === undefined ? base.notifications.new_mail : Boolean(notificationsRaw.new_mail),
    },
    signature_id: typeof input.signature_id === 'string' ? input.signature_id : null,
    show_images: input.show_images === 'always' ? 'always' : 'ask',
    conversation_view: input.conversation_view === undefined ? base.conversation_view : Boolean(input.conversation_view),
  };
}
