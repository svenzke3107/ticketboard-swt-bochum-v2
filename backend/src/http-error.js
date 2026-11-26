'use strict';

/** Fehler mit HTTP-Status, dessen Text dem Nutzer angezeigt werden darf. */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

module.exports = { HttpError };
