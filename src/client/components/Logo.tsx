import { cx } from '../lib/format';

export function Logo({ size = 32, showText = true, text = 'AeroMail', className }: { size?: number; showText?: boolean; text?: string; className?: string }) {
  return (
    <span className={cx('brand-logo', className)} aria-label={text}>
      <svg width={size} height={Math.round(size * 0.82)} viewBox="0 0 52 42" fill="none" aria-hidden="true">
        <rect x="2" y="5" width="48" height="32" rx="6" fill="#ffffff" />
        <path d="M5 34V12.5l9-5.5v27H5Z" fill="#4285f4" />
        <path d="M47 34V12.5l-9-5.5v27h9Z" fill="#34a853" />
        <path d="M5 12 26 28.5 47 12l-6-5H11l-6 5Z" fill="#ea4335" />
        <path d="M5 12v9.5l9 7V17l-9-5Z" fill="#fbbc04" />
        <path d="M5 12 26 28.5 18 34H5V12Z" fill="#4285f4" opacity=".92" />
        <path d="M5 12 26 28.5 18 34H5V12Z" fill="#4285f4" />
        <path d="M12.5 7 26 18.5 39.5 7H12.5Z" fill="#ea4335" />
      </svg>
      {showText && <span className="brand-logo-text">{text}</span>}
    </span>
  );
}

export default Logo;
