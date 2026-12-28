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
  incoming: boolean;
  ready: boolean;
  problem?: string;
  web: boolean;
  native: {
    checkout?: string;
    main?: string;
    configFile?: string;
    fingerprint?: string;
    issue?: string;
    adapter: Exclude<Adapter, 'web'>;
  };
}

/** The only part of a native configuration visible to the coordinator. */
export interface NativeReport {
  sessionId: string;
  adapter: Exclude<Adapter, 'web'>;
  ready: boolean;
  incoming: boolean;
}
