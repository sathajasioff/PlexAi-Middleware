// Supplies the GHL access token. Today: the location's private integration token from env.
// Later (OAuth / Marketplace app, see ROADMAP "Later"): load the encrypted token from the
// `Connection` table and refresh it before expiry; callers already await `getToken()`.

export class TokenManager {
  constructor(private readonly privateIntegrationToken: string) {
    if (!privateIntegrationToken) throw new Error('GHL token is empty');
  }

  async getToken(): Promise<string> {
    return this.privateIntegrationToken;
  }
}
