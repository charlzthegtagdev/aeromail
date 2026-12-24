export function Spinner({ size = 22, label = 'Loading' }: { size?: number; label?: string }) {
  return (
    <span className="spinner-wrap" role="status" aria-label={label}>
      <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />
    </span>
  );
}

export default Spinner;
