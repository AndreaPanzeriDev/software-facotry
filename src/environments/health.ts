export interface HealthcheckConfig {
  path: string;
  expected_status: number;
  timeout_seconds: number;
}

export async function checkHealth(
  baseUrl: string,
  healthcheck: HealthcheckConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const url = new URL(healthcheck.path, baseUrl);
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(healthcheck.timeout_seconds * 1000) });
    return response.status === healthcheck.expected_status;
  } catch {
    return false;
  }
}

export async function waitForHealth(
  baseUrl: string,
  healthcheck: HealthcheckConfig,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  intervalMs = 250,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await checkHealth(baseUrl, healthcheck, fetchImpl)) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
