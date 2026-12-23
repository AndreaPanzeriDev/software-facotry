export const validProjectConfig = {
  schema_version: 1,
  project: {
    id: "portal",
    name: "Customer Portal",
    repository: {
      owner: "example-org",
      name: "customer-portal",
      remote: "https://github.com/example-org/customer-portal",
    },
    github_project: { owner: "example-org", number: 12 },
  },
  verification: {
    commands: [
      {
        id: "unit-tests",
        command: "pnpm test",
        stages: ["test_verification", "master_pr"],
        timeout_seconds: 600,
      },
    ],
  },
  providers: {
    default_profile: "balanced",
    roles: {
      review: { profile: "high_reasoning", independent_from: ["build"] },
    },
  },
  integrations: {
    sentry: {
      enabled: true,
      host: "https://sentry.io",
      organization: "example-org",
      project: "customer-portal",
      environment: "production",
      credential_ref: "sentry",
      intake: { destination: "triage", min_events: 1, min_users: 1 },
    },
  },
};

export const validLocalConfig = {
  schema_version: 1,
  preview: { config: { project_name: "portal-local" } },
  credentials: {
    sentry: { type: "env", name: "SENTRY_AUTH_TOKEN" },
  },
  providers: { default_profile: "personal-low-cost" },
};
