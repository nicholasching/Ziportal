export const adapters = ['web', 'electron', 'electron-vite'] as const;
export type Adapter = (typeof adapters)[number];
export const adapterName: Record<Adapter, string> = {
  web: 'Web',
  electron: 'Electron',
  'electron-vite': 'Electron Vite',
};

export interface PreviewSetup {
  sessionId: string;
  active: Adapter;
  suggested: Adapter;
  proposed?: Adapter;
  persistent: boolean;
  sandboxOnly?: boolean;
  restricted?: boolean;
  isolationAvailable?: boolean;
  windowsSandbox?: boolean;
  hostIsolationAvailable?: boolean;
  liveOnly?: boolean;
  live?: boolean;
  includeUntracked?: boolean;
  profilePath?: string;
  incoming: boolean;
  ready: boolean;
  problem?: string;
  web: boolean;
  native: {
    checkout?: string;
    main?: string;
    configFile?: string;
    fingerprint?: string;
    scope?: string;
    issue?: string;
    adapter: Exclude<Adapter, 'web'>;
  };
}

/** The only part of a native configuration visible to the coordinator. */
export interface NativeReport {
  live?: boolean;
  localDefault?: boolean;
  sessionId: string;
  adapter: Exclude<Adapter, 'web'>;
  ready: boolean;
  incoming: boolean;
}
