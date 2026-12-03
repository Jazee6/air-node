import { WebAuthnError } from "@simplewebauthn/browser";
import { m } from "../paraglide/messages.js";
import { ApiError } from "./api.ts";

/** 把 Passkey 流程中的错误转换为用户可读的提示 */
export function passkeyErrorMessage(error: unknown): string {
  if (error instanceof WebAuthnError || (error instanceof DOMException && error.name === "NotAllowedError")) {
    return m.passkey_cancelled();
  }
  if (error instanceof ApiError) {
    if (error.code === "verification_failed") return m.login_failed();
    return m.error_generic();
  }
  if (error instanceof TypeError) return m.error_network();
  return m.error_generic();
}
