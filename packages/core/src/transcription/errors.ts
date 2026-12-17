export class TranscriptionError extends Error {
  constructor(
    message: string,
    public readonly provider: string,
    public readonly retryable: boolean,
    public readonly statusCode?: number,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = "TranscriptionError";
  }
}

export class RateLimitError extends TranscriptionError {
  constructor(provider: string, message: string, retryAfterSec?: number) {
    super(message, provider, true, 429, retryAfterSec);
    this.name = "RateLimitError";
  }
}

export class ProviderUnavailableError extends TranscriptionError {
  constructor(provider: string, message: string, retryable = true) {
    super(message, provider, retryable);
    this.name = "ProviderUnavailableError";
  }
}
