import { Icon } from './Icon';

export function Brand({ compact = false }: { compact?: boolean }) {
  return <div className={`brand ${compact ? 'brand-compact' : ''}`}><span className="brand-mark"><Icon name="plane" size={25} /></span>{!compact && <span>Web<span className="brand-light">Chat</span><span className="brand-dot">.</span></span>}</div>;
}
