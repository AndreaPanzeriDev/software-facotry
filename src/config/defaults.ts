export const DEFAULT_PROJECT_CONFIG = {
  branches: {
    production: "master",
    test: "test",
    feature_prefix: "factory/",
  },
  test_integration: {
    mode: "pull_request",
    merge_method: "squash",
    auto_merge: true,
  },
  preview: {
    adapter: "manual",
    reuse_running: true,
    start_if_needed: false,
    stop_policy: "never",
    url: "http://127.0.0.1:3000",
    healthcheck: {
      path: "/",
      expected_status: 200,
      timeout_seconds: 30,
    },
    config: {},
  },
  documentation: {
    language: "en",
    user_path: "docs/user",
    technical_path: "docs/technical",
    assets_path: "docs/assets",
    feature_map: ".factory/feature-map.json",
    bootstrap_on_setup: "create_or_align",
    screenshots: {
      required_when_visual: true,
      viewports: [
        { name: "desktop", width: 1920, height: 1080 },
        { name: "tablet", width: 1024, height: 768 },
        { name: "mobile", width: 375, height: 667 },
      ],
      privacy: "review_required",
    },
  },
  providers: {
    default_profile: "balanced",
    roles: {},
  },
  integrations: {},
  execution: {
    max_concurrent_runs: 1,
    max_attempts_per_role: 3,
    no_progress_cycles: 3,
    max_question_rounds: 12,
  },
  questions: {
    github_mirror: false,
  },
} as const;

export const DEFAULT_PROVIDER_PROFILES = [
  "balanced",
  "high_reasoning",
  "browser_capable",
  "research",
  "personal-low-cost",
] as const;

/** Every role a provider can be routed to. It mirrors the role enum of the task envelope. */
export const ROUTABLE_ROLES = [
  "intake",
  "collect",
  "plan",
  "build",
  "qa",
  "security_review",
  "review",
  "docs_research",
  "docs_user",
  "docs_technical",
  "docs_review",
  "ui",
  "ui_refine",
  "visual",
  "improve",
] as const;

