/** request() for the connectors: no usable answer becomes a code the app translates, with the service's name. */
import { request, RequestError, type Answer, type RequestOptions } from "../request";
import { shortNote } from "../ai/redact";
import { ApiError } from "./errors";

export async function call(name: string, url: string, init?: Parameters<typeof request>[1], o?: RequestOptions): Promise<Answer> {
  try {
    return await request(url, init, o);
  } catch (e) {
    throw e instanceof RequestError ? new ApiError(`service_${e.reason}:${name}`, 502, true) : e;
  }
}

/** The service's own refusal, shown as it is: "Kraken: EGeneral:Invalid arguments". Its text can hold anything. */
export function refusal(name: string, said: unknown, res: Pick<Answer, "status">, { status = 502, temporary = false } = {}): ApiError {
  const text = typeof said === "string" ? shortNote(said) : "";
  return new ApiError(`${name}: ${text || `HTTP ${res.status}`}`, status, temporary || res.status >= 500 || res.status === 429);
}
