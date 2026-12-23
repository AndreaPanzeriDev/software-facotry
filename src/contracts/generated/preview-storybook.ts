/* Generated from JSON Schema. Do not edit directly. */

export interface PreviewStorybookConfig {
  /**
   * @minItems 1
   */
  command: [string, ...string[]];
  cwd?: string;
  ready_path?: string;
  reuse_instructions?: string[];
  start_timeout_seconds?: number;
}
