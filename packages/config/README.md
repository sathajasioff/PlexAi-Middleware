# @plexai-mw/config

zod-validated env vars, grouped into fragments. Each service loads only what it needs:

```ts
import { loadConfig, baseEnv, ghlEnv } from '@plexai-mw/config';
const config = loadConfig({ ...baseEnv, ...ghlEnv }); // throws ConfigError listing every problem
```

Fragments: `baseEnv` (`DATABASE_URL`, `REDIS_URL`, ...), `httpEnv`, `ghlEnv`, `plexaiEnv`, `stripeApiEnv` (key only), `stripeEnv` (key + prices), `encryptionEnv`, `adminEnv`, `alertsEnv`, `monitoringEnv`. Empty values count as unset. Errors never contain values.
