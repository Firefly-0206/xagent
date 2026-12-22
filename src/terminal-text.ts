import { stripVTControlCharacters } from "node:util";

/** Sanitize external data before adding our own terminal styling. Drop lone
 * control bytes too, since escape sequences can span multiple stream events. */
export function terminalText(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n/g, "\n"))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
