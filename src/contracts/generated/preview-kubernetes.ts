/* Generated from JSON Schema. Do not edit directly. */

export interface PreviewKubernetesConfig {
  context: string;
  namespace: string;
  /**
   * @minItems 1
   */
  up_command: [string, ...string[]];
  /**
   * @minItems 1
   */
  down_command?: [string, ...string[]];
  reuse_instructions?: string[];
  start_timeout_seconds?: number;
}
