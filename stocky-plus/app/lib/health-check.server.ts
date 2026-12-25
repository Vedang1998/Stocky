import { changesAreStuck } from "../sync/stuck-changes.server";

/** The page is public, so it asks the database at most this often. */
const KEEP_ANSWER_MS = 30_000;
const DATABASE_ANSWER_MS = 5_000;

export type Health = {
  ok: boolean;
  text: "ok" | "changes from Shopify are waiting" | "the database does not answer";
};

const OK: Health = { ok: true, text: "ok" };
const STUCK: Health = { ok: false, text: "changes from Shopify are waiting" };
const NO_DATABASE: Health = { ok: false, text: "the database does not answer" };

/**
 * Answers whether ProPo works, for a checker outside that writes an e-mail
 * when it does not. While a question is still unanswered no second one is
 * asked, so a database that hangs does not lose its connections to this page.
 */
export function createHealthCheck(
  isStuck: () => Promise<boolean> = () => changesAreStuck(),
  {
    keepAnswerMs = KEEP_ANSWER_MS,
    databaseAnswerMs = DATABASE_ANSWER_MS,
  }: { keepAnswerMs?: number; databaseAnswerMs?: number } = {},
): () => Promise<Health> {
  let answer: Promise<Health> | null = null;

  const ask = async (): Promise<Health> => {
    try {
      return (await isStuck()) ? STUCK : OK;
    } catch (error) {
      console.warn(
        "Health check could not ask the database:",
        error instanceof Error ? error.message : error,
      );
      return NO_DATABASE;
    }
  };

  return async () => {
    if (!answer) {
      answer = ask();
      void answer.then((health) => {
        if (!health.ok) console.warn(`Health check: ${health.text}`);
        setTimeout(() => (answer = null), keepAnswerMs).unref();
      });
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Health>((resolve) => {
      timer = setTimeout(() => resolve(NO_DATABASE), databaseAnswerMs);
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  };
}
