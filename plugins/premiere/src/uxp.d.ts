declare module "uxp" {
  export interface UxpEntrypoints {
    setup(options: {
      plugin?: { create: () => void; destroy?: () => void };
      panels?: Record<string, { show?: () => void; hide?: () => void; destroy?: () => void }>;
    }): void;
  }

  export interface SecureStorage {
    getItem(key: string): Promise<Uint8Array | null>;
    setItem(key: string, value: string): Promise<void>;
    removeItem(key: string): Promise<void>;
  }

  export const entrypoints: UxpEntrypoints;
  export const storage: { secureStorage: SecureStorage };
  export const versions: { plugin: string; uxp?: string };
}
