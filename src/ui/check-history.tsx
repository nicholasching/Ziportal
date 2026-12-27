import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

// Read-only requests stay local to this screen. Share in-flight reads and a handful of
// recent responses so moving between checks doesn't trigger a page-wide refresh.
export function useCheckHistory<T>(
  key: string | undefined,
  read: () => Promise<T>,
  unavailable: T,
  enabled = true,
) {
  const requests = useRef(new Map<string, Promise<T>>());
  const [last, setLast] = useState<{ key: string; data: T; revision: number }>();
  const [revision, setRevision] = useState(0);
  const load = useEffectEvent(async () => read());
  useEffect(() => {
    if (!key) {
      setLast(undefined);
      return;
    }
    if (!enabled) return;
    let active = true;
    const cache = requests.current;
    let request = cache.get(key);
    if (!request) {
      request = load();
      cache.set(key, request);
      if (cache.size > 8) cache.delete(cache.keys().next().value!);
    }
    const show = (data: T) => {
      if (active) setLast({ key, data, revision });
    };
    void request.then(show, () => {
      if (cache.get(key) === request) cache.delete(key);
      show(unavailable);
    });
    return () => {
      active = false;
    };
  }, [key, revision, enabled]);
  return {
    data: key ? last?.data : undefined,
    pending: enabled && !!key && (last?.key !== key || last.revision !== revision),
    retry: () => setRevision((n) => n + 1),
  };
}

// Keep outgoing content inert until its height reaches zero. When a different check
// replaces it, measure both real layouts before paint, including any open metadata.
export function CheckReveal<T extends object>({
  value,
  busy = false,
  children,
}: {
  value?: T;
  busy?: boolean;
  children: (data: T) => ReactNode;
}) {
  const [shown, setShown] = useState<T>();
  const box = useRef<HTMLDivElement>(null);
  const start = useRef(0);
  const motion = useRef<Animation | undefined>(undefined);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    if (value !== shown || motion.current) {
      start.current = node.getBoundingClientRect().height;
      motion.current?.cancel();
      motion.current = undefined;
    }
    if (value && value !== shown) {
      setShown(value);
      return;
    }
    const end = value ? node.getBoundingClientRect().height : 0;
    if (start.current === end || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (!value) setShown(undefined);
      return;
    }
    const animation = node.animate([{ height: start.current + 'px' }, { height: end + 'px' }], {
      duration: value ? 245 : 200,
      easing: 'cubic-bezier(.22,.78,.23,1)',
      fill: value ? 'none' : 'forwards',
    });
    motion.current = animation;
    animation.onfinish = () => {
      if (motion.current !== animation) return;
      motion.current = undefined;
      if (!value) setShown(undefined);
    };
  }, [value, shown]);
  if (!shown && !value) return null;
  return (
    <div className="check-reveal" ref={box} aria-hidden={!value} aria-busy={busy} inert={!value || busy}>
      {shown && children(shown)}
    </div>
  );
}
