// Stripe price ids are account-tied and come from NEXT_PUBLIC_* env vars with no fallback. Seed
// real-format dummy ids so lib/entitlements/registry.ts resolves its staged price rows and
// registry.test.ts's "both stages real" guard still checks the wiring. Not real Stripe prices.
// Mirrors the seeds in apps/client/vitest.setup.ts.
process.env.NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_TEST ??= 'price_test_org_sub';
process.env.NEXT_PUBLIC_STRIPE_PRICE_ORG_SUB_PROD ??= 'price_prod_org_sub';
process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_TEST ??= 'price_test_professional';
process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO_PROD ??= 'price_prod_professional';
process.env.NEXT_PUBLIC_STRIPE_PRICE_LIBONC_TEST ??= 'price_test_libonc_pro';
process.env.NEXT_PUBLIC_STRIPE_PRICE_LIBONC_PROD ??= 'price_prod_libonc_pro';
process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_TEST ??= 'price_test_k2plus_monthly';
process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_MONTHLY_PROD ??= 'price_test_k2plus_monthly_prod';
process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_TEST ??= 'price_test_k2plus_yearly';
process.env.NEXT_PUBLIC_STRIPE_PRICE_K2PLUS_YEARLY_PROD ??= 'price_test_k2plus_yearly_prod';

// Real-Mongo suites mint and store secrets without going through connectDB, so nothing loads the
// at-rest keyring. Load "no key" (plaintext) so they run as they did before the keyring throws.
import { configureSecretsAtRest } from '@bike4mind/utils/security';
configureSecretsAtRest(undefined);
