export class TenantAccessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TenantAccessError";
    this.code = code;
  }
}

export class TenantAuthorityError extends TenantAccessError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "TenantAuthorityError";
  }
}

/**
 * The request body is larger than the tenant guard reads. It keeps the
 * guard's code for every limit, so callers that match on the code see no
 * change; a page that takes a file can catch this class to say the file is
 * too large.
 */
export class RequestBodyTooLargeError extends TenantAuthorityError {
  constructor() {
    super(
      "client_shop_hint_limit",
      "Client shop-hint inspection exceeded maximum body byte size",
    );
    this.name = "RequestBodyTooLargeError";
  }
}
