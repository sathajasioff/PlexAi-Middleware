# @plexai-mw/config

zod-validated env vars, grouped into fragments. Each service loads only what it needs:

```ts
import { loadConfig, baseEnv, ghlEnv } from '@plexai-mw/config';
const config = loadConfig({ ...baseEnv, ...ghlEnv }); // throws ConfigError listing every problem
```

Fragments: `baseEnv`, `httpEnv`, `webhookSecretsEnv`, `ghlEnv`, `plexaiEnv`, `stripeEnv`, `encryptionEnv`, `adminEnv`, `alertsEnv`, `monitoringEnv`. Empty values count as unset. Errors never contain values.
