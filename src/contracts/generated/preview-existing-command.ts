/* Generated from JSON Schema. Do not edit directly. */

export interface PreviewExistingCommandConfig {
  /**
   * @minItems 1
   */
  command: [string, ...string[]];
  cwd?: string;
  reuse_instructions?: string[];
  start_instructions?: string[];
  start_timeout_seconds?: number;
}
