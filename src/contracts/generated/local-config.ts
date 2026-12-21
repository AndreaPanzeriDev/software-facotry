/* Generated from JSON Schema. Do not edit directly. */

export interface LocalConfig {
  schema_version: 1;
  preview?: {
    config: {
      [k: string]: unknown;
    };
  };
  credentials?: {
    [k: string]: {
      type: 'env' | 'keychain';
      name?: string;
      service?: string;
      account?: string;
    };
  };
  providers?: {
    default_profile: string;
    profiles?: {
      [k: string]: Profile;
    };
  };
}
export interface Profile {
  provider: 'opencode' | 'claude_code' | 'codex' | 'openrouter';
  model: string;
  options?: {
    [k: string]: unknown;
  };
}
