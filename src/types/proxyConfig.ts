/**
 * src/types/proxyConfig.ts — shape + defaults for the operator-settable nginx
 * reverse-proxy config. Persisted as a single JSON blob in the Setting table
 * under key `proxyConfig` (see src/services/proxyConfigService.ts).
 *
 * managedMode is the opt-in gate for the refuse-and-banner drift UX: existing
 * installs (before this feature shipped) start with managedMode=false and the
 * GUI controls remain read-only until the operator clicks "Adopt managed
 * mode." Fresh installs via migrate-to-nginx.sh seed managedMode=true.
 *
 * lastAppliedHash is sha256 of the rendered config the LAST time Polaris
 * wrote it. updateService.ts compares against the on-disk file's hash to
 * detect hand-edits between writes.
 */

export type TlsProtocol = "TLSv1.2" | "TLSv1.3";

interface ProxyConfigHsts {
  enabled: boolean;
  maxAgeSeconds: number;
  includeSubDomains: boolean;
  preload: boolean;
}

/**
 * The plain-HTTP listener that answers ACME HTTP-01 challenges (business rule
 * 222). Written ONLY by certRotationService from the certRenewal Setting — the
 * proxy routes refuse it — and rendered as a second nginx server block. The
 * names are the certificate's: the stock nginx port-80 default server would
 * answer any Host not listed, so the block names every one.
 */
export interface ProxyConfigAcmeHttp {
  port: number;
  names: string[];
}

export interface ProxyConfig {
  httpsPort: number;
  hsts: ProxyConfigHsts;
  tlsProtocols: TlsProtocol[];
  http3Enabled: boolean;
  prometheusAllowIps: string[];
  /** null = no HTTP-01 listener (the default). */
  acmeHttp: ProxyConfigAcmeHttp | null;
  managedMode: boolean;
  lastAppliedAt: string | null;
  lastAppliedHash: string | null;
}

export function defaultProxyConfig(): ProxyConfig {
  return {
    httpsPort: 443,
    hsts: {
      enabled: true,
      maxAgeSeconds: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    tlsProtocols: ["TLSv1.2", "TLSv1.3"],
    http3Enabled: true,
    prometheusAllowIps: [],
    acmeHttp: null,
    managedMode: false,
    lastAppliedAt: null,
    lastAppliedHash: null,
  };
}
