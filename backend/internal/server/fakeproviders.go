package server

import (
	"log"
	"net/url"
	"os"
	"strings"
	"sync"
)

// Port of fakeproviders.js. TEST ONLY: send Stripe / Square / PayPal calls to a fake payment server on this computer,
// so the contract tests can check checkout creation and refunds without a real account.
//
// STRIPE_API_BASE / SQUARE_API_BASE / PAYPAL_API_BASE (e.g. http://127.0.0.1:8129) are used only when ALL of these hold:
//  1. BUZZHUB_TEST_PROVIDERS=1 is set (nothing in the repository's deploy files sets it);
//  2. NODE_ENV and APP_ENV are not "production";
//  3. no RAILWAY_* variable is set (Railway gives every deployment RAILWAY_ENVIRONMENT_ID, RAILWAY_PROJECT_ID, ...);
//  4. that provider is in test mode: a sk_test_ Stripe key, SQUARE_ENVIRONMENT=sandbox, PAYPAL_ENVIRONMENT=sandbox,
//     so live keys are never sent anywhere but the real provider;
//  5. the address is http(s) on localhost or 127.0.0.1 (only the scheme, host and port are used).
//
// Otherwise the real provider address is used and, if a *_API_BASE was set, why it was ignored is logged once.

var fakeProvidersSeen sync.Map

func fakeProvidersRefusal(sandbox bool, raw string) string {
	if os.Getenv("BUZZHUB_TEST_PROVIDERS") != "1" {
		return "BUZZHUB_TEST_PROVIDERS=1 is not set"
	}
	if os.Getenv("NODE_ENV") == "production" || os.Getenv("APP_ENV") == "production" {
		return "this is a production server"
	}
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "RAILWAY_") {
			return "this server runs on Railway"
		}
	}
	if !sandbox {
		return "the provider is not in test (sandbox) mode"
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "it is not a web address"
	}
	host := strings.ToLower(u.Hostname())
	if (u.Scheme != "http" && u.Scheme != "https") || (host != "localhost" && host != "127.0.0.1") {
		return "it must be on localhost or 127.0.0.1"
	}
	return ""
}

// providerBase is the base address for a provider: real, or the test override when every check above passes.
func providerBase(envName, real string, sandbox bool) string {
	raw := strings.TrimSpace(os.Getenv(envName))
	if raw == "" {
		return real
	}
	key := envName + "|0"
	if sandbox {
		key = envName + "|1"
	}
	if v, ok := fakeProvidersSeen.Load(key); ok {
		return v.(string)
	}
	base := real
	area, what := "payments", "payment calls"
	if envName == "MAIL_API_BASE" {
		area, what = "mail", "emails"
	}
	if why := fakeProvidersRefusal(sandbox, raw); why != "" {
		log.Printf("[%s] %s is ignored: %s.", area, envName, why)
	} else {
		u, _ := url.Parse(raw)
		base = strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
		log.Printf("[%s] TEST MODE: %s sends %s to %s.", area, envName, what, base)
	}
	if v, loaded := fakeProvidersSeen.LoadOrStore(key, base); loaded {
		return v.(string)
	}
	return base
}

// stripeAPIBase is https://api.stripe.com, or the test override above.
func stripeAPIBase() string {
	return providerBase("STRIPE_API_BASE", "https://api.stripe.com", strings.HasPrefix(os.Getenv("STRIPE_SECRET_KEY"), "sk_test_"))
}

// mailTestBase (round 58, TEST ONLY): MAIL_API_BASE (e.g. http://127.0.0.1:18182) sends every email (emailGuest) as JSON
// to <base>/send on the contract test's fake mail server instead of SMTP. Same checks as above, with a test key
// (MAIL_API_KEY starting with mk_test_). Otherwise "" (ignored, logged once) and email works as before.
func mailTestBase() string {
	if strings.TrimSpace(os.Getenv("MAIL_API_BASE")) == "" {
		return ""
	}
	return providerBase("MAIL_API_BASE", "", strings.HasPrefix(os.Getenv("MAIL_API_KEY"), "mk_test_"))
}
