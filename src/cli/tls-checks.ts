import {
  HYBRID_KEY_EXCHANGE,
  RuntimeSupportError,
  caTrustCode,
  describeCaMismatch,
  probeKeyExchange,
  probeServerCertificate,
  supportsHybridKeyExchange,
  tlsRuntimeVersions,
} from '../pki.ts';
import type { ConnectionDoctorCheck, LocalCheckResult, LocalDoctorCheck } from './doctor.ts';

/**
 * The `key_exchange` doctor check. `negotiated` is the group a verified connection to control used, null when that
 * connection succeeded but the runtime did not report the group, and undefined when control could not be reached. Any
 * ML-KEM group (`X25519MLKEM768`, `SecP256r1MLKEM768`, `MLKEM1024`, ...) counts as post-quantum. It tests the running
 * process, since `node` on PATH can be a different runtime.
 */
export function keyExchangeCheck(options: {
  negotiated?: string | null;
  supported: boolean;
  versions: { node?: string; openssl?: string };
}): LocalCheckResult {
  const { negotiated, supported, versions } = options;
  const runtime = `Node ${versions.node ?? 'unknown'}, OpenSSL ${versions.openssl ?? 'unknown'}`;
  const recordable =
    'classical key exchange that a future quantum computer can decrypt from a recording';
  if (negotiated && /MLKEM/i.test(negotiated))
    return { ok: true, output: `${negotiated} with control (${runtime})` };
  if (negotiated)
    return {
      ok: false,
      error: supported
        ? `control negotiated ${negotiated}, ${recordable}; this machine offers ${HYBRID_KEY_EXCHANGE}, so control's runtime does not, or something between them terminates TLS: upgrade control with tug control upgrade`
        : `control negotiated ${negotiated}, ${recordable}; ${runtime} cannot offer ${HYBRID_KEY_EXCHANGE}: run tug on Node 24.19+`,
    };
  if (!supported)
    return {
      ok: false,
      error: `${runtime} cannot offer ${HYBRID_KEY_EXCHANGE}, so connections to control use ${recordable}; run tug on Node 24.19+`,
    };
  if (negotiated === null)
    return {
      ok: true,
      output: `${HYBRID_KEY_EXCHANGE} offered (${runtime}); the runtime did not report the group control chose`,
    };
  return {
    ok: true,
    skipped: `not verified: control unreachable; this machine offers ${HYBRID_KEY_EXCHANGE} (${runtime})`,
  };
}

/** `key_exchange`: the key exchange group a connection to control negotiates, from this process's runtime. */
export const keyExchangeDoctorCheck: LocalDoctorCheck = {
  name: 'key_exchange',
  run: async ({ credential, controlUrl }) =>
    keyExchangeCheck({
      // A failed probe is reported by the connection checks; this check then says the group is not verified.
      negotiated: credential
        ? await probeKeyExchange(credential, controlUrl).catch(() => undefined)
        : undefined,
      supported: supportsHybridKeyExchange(),
      versions: tlsRuntimeVersions(),
    }),
};

/** `control_connection`: a runtime without ML-DSA reaches no ML-DSA control, so report it with the local checks rather than stop. */
export const controlConnectionDoctorCheck: ConnectionDoctorCheck = {
  name: 'control_connection',
  explain: async (error) =>
    error instanceof RuntimeSupportError ? { ok: false, error: error.message } : null,
};

/** `control_server_cert`: names both fingerprints on a trust mismatch, so the operator can compare the credential with the server in one look. */
export const controlServerCertDoctorCheck: ConnectionDoctorCheck = {
  name: 'control_server_cert',
  explain: async (error, { credential, controlUrl }) => {
    const code = caTrustCode(error);
    if (!code || !credential) return null;
    let presented: string;
    try {
      const cert = await probeServerCertificate(credential);
      presented = `, server presented ${cert.issuer} leaf ${cert.leafFingerprint}`;
    } catch {
      presented = ', no TLS answer from the control address';
    }
    return {
      ok: false,
      error: `${describeCaMismatch(credential, controlUrl ?? credential.url)} (${code}${presented})`,
    };
  },
};
