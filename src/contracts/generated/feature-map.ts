/* Generated from JSON Schema. Do not edit directly. */

export interface FeatureMap {
  version: 1;
  features: {
    id: string;
    title: string;
    user_doc: string;
    technical_doc: string;
    status?: 'documented' | 'partial';
  }[];
}
