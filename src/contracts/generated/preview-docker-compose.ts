/* Generated from JSON Schema. Do not edit directly. */

export interface PreviewDockerComposeConfig {
  service: string;
  compose_file?: string;
  project_name?: string;
  up_args?: string[];
  down_args?: string[];
  reuse_instructions?: string[];
  start_timeout_seconds?: number;
}
