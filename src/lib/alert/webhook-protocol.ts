// Plaintext delivery is opt-in for development and always disabled in production.
export function isAllowedWebhookProtocol(protocol: string): boolean {
  return protocol === 'https:' || (
    protocol === 'http:' &&
    process.env.NODE_ENV !== 'production' &&
    process.env.ALERT_ALLOW_INSECURE_WEBHOOKS === 'true'
  );
}
