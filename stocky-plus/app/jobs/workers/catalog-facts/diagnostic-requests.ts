import type { TenantAuthority } from "../../../tenant/authority.server";
import type { PresenceAuthorityDomain } from "./absence";
import { reconcileCatalogDiagnostics } from "./diagnostic-reconciler";

export const CATALOG_DIAGNOSTICS_DELAY_MS = 30_000;

/**
 * Recounting a domain's sync health reads every fact the shop has in it, which
 * takes over a second at 750,000 stock levels. A shop that gets hundreds of
 * webhooks a minute cannot afford that for each of them, so a request waits a
 * moment and one recount answers all that came in the meantime. A change that
 * arrives while the recount runs asks for the next one, so the last change is
 * always counted. Recounts run one at a time.
 *
 * Requests are held in memory and not tried again. When the worker stops with
 * one waiting, or a recount fails, the stored health stays as it was until the
 * next change or sync in that domain.
 */
export function createDiagnosticRequests(
  recount: (
    authority: TenantAuthority,
    domain: PresenceAuthorityDomain,
  ) => Promise<unknown> = reconcileCatalogDiagnostics,
  delayMs: number = CATALOG_DIAGNOSTICS_DELAY_MS,
) {
  const waiting = new Set<string>();
  let running: Promise<unknown> = Promise.resolve();

  return function requestCatalogDiagnostics(
    authority: TenantAuthority,
    domain: PresenceAuthorityDomain,
  ): void {
    const key = `${authority.shopId}:${domain}`;
    if (waiting.has(key)) return;
    waiting.add(key);
    setTimeout(() => {
      running = running.then(async () => {
        waiting.delete(key);
        try {
          await recount(authority, domain);
        } catch (error) {
          console.error(
            `Sync health of ${domain} for shop ${authority.shopId} could not be recounted:`,
            error instanceof Error ? error.message : error,
          );
        }
      });
    }, delayMs).unref();
  };
}

export const requestCatalogDiagnostics = createDiagnosticRequests();
