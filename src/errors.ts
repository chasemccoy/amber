/**
 * An expected, user-fixable failure (missing optional dependency, bad flag
 * combination, unreachable URL). The CLI prints these as a plain message —
 * stack traces are reserved for actual bugs.
 */
export class AmberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmberError";
  }
}

/**
 * The Wayback Machine answered 429: it is blocking this connection. Every
 * further request risks prolonging that, so this one is never retried, never
 * recorded as a missing asset, and never answered by falling back to another
 * capture mode. It ends the archive.
 */
export class WaybackRefusedError extends AmberError {
  constructor() {
    super(
      "the Wayback Machine is refusing requests from this connection (HTTP 429), so amber stopped and saved nothing. " +
        "Wait before trying again. If it lasts, open web.archive.org in a browser: its block page says who to email.",
    );
    this.name = "WaybackRefusedError";
  }
}
