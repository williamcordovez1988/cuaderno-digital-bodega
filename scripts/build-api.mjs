import { build } from 'esbuild';
import fs from 'fs';
import path from 'path';

const entries = [
  {
    in: 'src/server/handlers/adminTempPassword.ts',
    out: 'api/admin/temp-password.mjs',
  },
  {
    in: 'src/server/handlers/authRequestTempPassword.ts',
    out: 'api/auth/request-temp-password.mjs',
  },
  {
    in: 'src/server/handlers/authTwoFactor.ts',
    out: 'api/auth/2fa.mjs',
  },
  {
    in: 'src/server/handlers/whatsappSale.ts',
    out: 'api/webhooks/whatsapp-sale.mjs',
  },
  {
    in: 'src/server/handlers/manageStaffUser.ts',
    out: 'api/org/staff.mjs',
  },
  {
    in: 'src/server/handlers/telegramWebhook.ts',
    out: 'api/webhook/telegram.mjs',
  },
  {
    in: 'src/server/handlers/pagoMovilWebhook.ts',
    out: 'api/pago-movil-webhook.mjs',
  },
];

async function run() {
  for (const entry of entries) {
    fs.mkdirSync(path.dirname(entry.out), { recursive: true });
    await build({
      entryPoints: [entry.in],
      outfile: entry.out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      sourcemap: false,
      minify: false,
      banner: {
        js: `import { createRequire as __createRequire } from 'node:module';
import { fileURLToPath as __fileURLToPath } from 'node:url';
import { dirname as __dirnameFn } from 'node:path';
const require = __createRequire(import.meta.url);
const __filename = __fileURLToPath(import.meta.url);
const __dirname = __dirnameFn(__filename);`,
      },
      logLevel: 'info',
    });
  }
  console.log('✅ Built ESM Vercel API functions in api/**/*.mjs');
}

run().catch((err) => {
  console.error('❌ Failed building API ESM bundles:', err);
  process.exit(1);
});
