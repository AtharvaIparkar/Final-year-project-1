import pino, { type DestinationStream, type Logger } from "pino";

export function createLogger(
  level: string = "info",
  destination?: DestinationStream,
): Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers['x-internal-token']",
        "res.headers['set-cookie']",
        "*.password",
        "*.passwordHash",
        "*.token",
        "*.accessToken",
        "*.refreshToken",
        "*.secret",
        "*.apiKey",
      ],
      censor: "[REDACTED]",
    },
  };

  return destination ? pino(options, destination) : pino(options);
}
