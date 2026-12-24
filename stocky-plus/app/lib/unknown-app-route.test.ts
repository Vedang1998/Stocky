import { describe, expect, it } from "vitest";
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { describeRouteError } from "./route-error";
import { loader } from "../routes/app.$";

describe("an address under /app that no page owns", () => {
  it("answers with a 404 that shows the standard not-found page", () => {
    let thrown: unknown;
    try {
      loader();
    } catch (error) {
      thrown = error;
    }

    // The router turns this into an error response with the same status and
    // no body, which the app's error page renders as the standard 404.
    expect(thrown).toMatchObject({ data: null, init: { status: 404 } });
    expect(
      describeRouteError(new ErrorResponseImpl(404, "Not Found", null)),
    ).toEqual({
      status: 404,
      title: "Page not found",
      message: "This page doesn't exist or is no longer available.",
    });
  });
});
