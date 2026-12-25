// TEST ONLY: send Stripe / Square / PayPal calls to a fake payment server on this computer, so the contract tests can
// check checkout creation and refunds without a real account. Ported to Go in backend/internal/server/fakeproviders.go.
//
// STRIPE_API_BASE / SQUARE_API_BASE / PAYPAL_API_BASE (e.g. http://127.0.0.1:8129) are used only when ALL of these hold:
//   1. BUZZHUB_TEST_PROVIDERS=1 is set (nothing in the repository's deploy files sets it);
//   2. NODE_ENV and APP_ENV are not "production" (`npm start`, which Railway runs, sets NODE_ENV=production);
//   3. no RAILWAY_* variable is set (Railway gives every deployment RAILWAY_ENVIRONMENT_ID, RAILWAY_PROJECT_ID, ...);
//   4. that provider is in test mode: a sk_test_ Stripe key, SQUARE_ENVIRONMENT=sandbox, PAYPAL_ENVIRONMENT=sandbox,
//      so live keys are never sent anywhere but the real provider;
//   5. the address is http(s) on localhost or 127.0.0.1 (only the scheme, host and port are used).
// Otherwise the real provider address is used and, if a *_API_BASE was set, why it was ignored is logged once.
const LOCAL = new Set(['localhost', '127.0.0.1']);
const seen = new Map();

export function refusal(sandbox, raw) {
  if (process.env.BUZZHUB_TEST_PROVIDERS !== '1') return 'BUZZHUB_TEST_PROVIDERS=1 is not set';
  if (process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production') return 'this is a production server';
  if (Object.keys(process.env).some((k) => k.startsWith('RAILWAY_'))) return 'this server runs on Railway';
  if (!sandbox) return 'the provider is not in test (sandbox) mode';
  let u; try { u = new URL(raw); } catch { return 'it is not a web address'; }
  if (!['http:', 'https:'].includes(u.protocol) || !LOCAL.has(u.hostname)) return 'it must be on localhost or 127.0.0.1';
  return '';
}

/** The base address for a provider: `real`, or the test override when every check above passes. */
export function providerBase(envName, real, sandbox) {
  const raw = (process.env[envName] || '').trim();
  if (!raw) return real;
  const key = `${envName}|${sandbox ? 1 : 0}`;
  if (!seen.has(key)) {
    const why = refusal(sandbox, raw);
    seen.set(key, why ? real : new URL(raw).origin);
    const area = envName === 'MAIL_API_BASE' ? ['mail', 'emails'] : ['payments', 'payment calls'];
    console.warn(why ? `[${area[0]}] ${envName} is ignored: ${why}.` : `[${area[0]}] TEST MODE: ${envName} sends ${area[1]} to ${new URL(raw).origin}.`);
  }
  return seen.get(key);
}

// TEST ONLY mail (round 58): MAIL_API_BASE (e.g. http://127.0.0.1:18182) sends every email (emailGuest in notify.js) as
// JSON to <base>/send on a fake mail server the contract test runs, instead of the business's SMTP mailbox. Same checks
// as above: BUZZHUB_TEST_PROVIDERS=1, not production, no RAILWAY_* variable, localhost / 127.0.0.1 only, and a test key
// (MAIL_API_KEY starting with mk_test_). Otherwise it is ignored (logged once) and email works as before (SMTP_* or off).
export function mailTestBase() {
  if (!(process.env.MAIL_API_BASE || '').trim()) return '';
  return providerBase('MAIL_API_BASE', '', (process.env.MAIL_API_KEY || '').startsWith('mk_test_'));
}
