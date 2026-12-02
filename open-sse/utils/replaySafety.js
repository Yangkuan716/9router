import { HTTP_STATUS } from "../config/runtimeConfig.js";

// Internal metadata stays on the Response object and is never sent as a header.
const NOT_STARTED = Symbol.for("9router.executionNotStarted");

export function markExecutionNotStarted(response) {
  Object.defineProperty(response, NOT_STARTED, { value: true });
  return response;
}

export function executionNotStarted(response) {
  return response?.[NOT_STARTED] === true;
}

// These HTTP responses explicitly reject the submitted request before generation.
export function isRejectedBeforeExecution(status) {
  return [HTTP_STATUS.BAD_REQUEST, HTTP_STATUS.UNAUTHORIZED, HTTP_STATUS.PAYMENT_REQUIRED,
    HTTP_STATUS.FORBIDDEN, HTTP_STATUS.NOT_FOUND, HTTP_STATUS.NOT_ACCEPTABLE,
    HTTP_STATUS.RATE_LIMITED].includes(status);
}
