/** Input that can never become a valid Shopify inventory write. */
export class InventoryOperationValidationError extends Error {
  readonly code = "INVENTORY_OPERATION_INVALID" as const;

  constructor(
    message: string,
    readonly issues: readonly string[] = [message],
  ) {
    super(message);
    this.name = "InventoryOperationValidationError";
  }
}

/** The idempotency key was already used for a different payload. */
export class InventoryOperationConflictError extends Error {
  readonly code = "INVENTORY_OPERATION_KEY_REUSED" as const;

  constructor(
    readonly idempotencyKey: string,
    readonly existingOperationId: string,
  ) {
    super(
      `Idempotency key "${idempotencyKey}" was already used for a different inventory change.`,
    );
    this.name = "InventoryOperationConflictError";
  }
}

/** The document an operation belongs to stopped accepting stock changes. */
export class InventoryDocumentClosedError extends Error {
  readonly code = "INVENTORY_DOCUMENT_CLOSED" as const;

  constructor(readonly source: { type: string; id: string }) {
    super(`${source.type} ${source.id} no longer accepts inventory changes.`);
    this.name = "InventoryDocumentClosedError";
  }
}

/** Time limits of one database transaction, in milliseconds. */
export interface TransactionLimits {
  /** How long to wait for a connection before the transaction starts. */
  maxWait: number;
  /** How long the transaction may run. */
  timeout: number;
}

/**
 * Whether the database refused a transaction for time: it could not start
 * within `maxWait`, or it ran past `timeout` and its next statement or its
 * commit was refused (Prisma's P2028). Treated as not saved; a caller must
 * still be safe if it was.
 */
export const isTransactionTimeout = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  (err as { code?: unknown }).code === "P2028";

/**
 * The transaction that records a new operation for a document ran out of
 * time, for instance while it waited for the document's lock. That operation
 * was not recorded, so nothing was sent for it.
 */
export class InventoryDocumentBusyError extends Error {
  readonly code = "INVENTORY_DOCUMENT_BUSY" as const;

  constructor(
    readonly source: { type: string; id: string },
    options?: { cause?: unknown },
  ) {
    super(
      `${source.type} ${source.id} could not be checked in time; nothing was recorded.`,
      options,
    );
    this.name = "InventoryDocumentBusyError";
  }
}

export class InventoryOperationNotFoundError extends Error {
  readonly code = "INVENTORY_OPERATION_NOT_FOUND" as const;

  constructor(readonly operationId: string) {
    super("Inventory operation not found");
    this.name = "InventoryOperationNotFoundError";
  }
}

/** The caller may not perform this inventory write. */
export class InventoryPermissionError extends Error {
  readonly code = "INVENTORY_PERMISSION_DENIED" as const;

  constructor(message: string) {
    super(message);
    this.name = "InventoryPermissionError";
  }
}
