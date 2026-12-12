export type LoginEvent = "submitted" | "accepted" | "rejected";

/** Authenticate the configured account once per game connection. */
export function easyAuthLogin(
  password: string,
  send: (command: string) => void,
  record: (event: LoginEvent) => void,
) {
  let submitted = false;
  let finished = false;
  return (line: string, kind: string, component: unknown) => {
    if (kind !== "system" || finished) return;
    const key = JSON.stringify(component) ?? "";
    if (
      submitted &&
      /text\.easyauth\.(successfullyAuthenticated|alreadyAuthenticated)/.test(
        key,
      )
    ) {
      finished = true;
      record("accepted");
    } else if (
      submitted &&
      /text\.easyauth\.(wrongPassword|loginTriesExceeded|registerRequired)/.test(
        key,
      )
    ) {
      finished = true;
      record("rejected");
    } else if (
      !submitted &&
      (/text\.easyauth\.loginRequired/.test(key) ||
        /(?:^|\s)\/login\b/i.test(line))
    ) {
      submitted = true;
      // EasyAuth accepts a Brigadier string argument. JSON quoting escapes
      // quotes and backslashes while preserving spaces and punctuation.
      send("/login " + JSON.stringify(password));
      record("submitted");
    }
  };
}
