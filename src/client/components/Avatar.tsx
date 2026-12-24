import { colorForSeed, cx, initials } from '../lib/format';

export interface AvatarProps {
  name?: string | null;
  email?: string | null;
  src?: string | null;
  size?: number;
  className?: string;
  title?: string;
}

export function Avatar({ name, email, src, size = 32, className, title }: AvatarProps) {
  const label = (name || email || '?').trim();
  const bg = colorForSeed(email || name || '');
  const fontSize = Math.max(10, Math.round(size * 0.4));
  if (src) {
    return (
      <img
        src={src}
        alt={label}
        title={title || label}
        className={cx('avatar', 'avatar-img', className)}
        style={{ width: size, height: size, fontSize }}
      />
    );
  }
  return (
    <span
      className={cx('avatar', className)}
      style={{ width: size, height: size, fontSize, background: bg }}
      title={title || label}
      aria-label={label}
      role="img"
    >
      {initials(name || email)}
    </span>
  );
}

export default Avatar;
