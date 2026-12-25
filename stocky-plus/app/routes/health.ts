import { createHealthCheck } from "../lib/health-check.server";

const readHealth = createHealthCheck();

/**
 * For a checker outside, without a sign-in: 200 when ProPo works, 503 when
 * not. It must stay free of shop data. It is not the health check of the web
 * service itself: a database that is away would restart the web for nothing.
 */
export async function loader() {
  const { ok, text } = await readHealth();
  return new Response(text, {
    status: ok ? 200 : 503,
    headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
  });
}
