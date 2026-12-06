import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type https from 'node:https';
import path from 'node:path';
import type { ControlDoctorCheck } from '../doctor.ts';
import { namesKey, writeFileDurable } from '../pki.ts';
import type { Pki, serverNames } from '../pki.ts';
import { EXPIRY_WARN_DAYS, certificateExpiry } from './diagnostics.ts';

/**
 * TLS options for the single control listener: TLS 1.3, a client certificate from the pinned CA on every connection
 * (failures end the handshake before any HTTP is parsed) and no session resumption, so each connection that carries
 * requests has presented its certificate in a full handshake.
 */
export function serverTlsOptions(options: {
  cert: string;
  key: string;
  ca: string;
}): https.ServerOptions {
  return {
    cert: options.cert,
    key: options.key,
    ca: options.ca,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    requestCert: true,
    rejectUnauthorized: true,
    // OpenSSL can fall back to stateful TLS 1.3 tickets, so the ticket option alone is not enough: the empty session
    // id context and zero timeout make the cache refuse everything, and the gate still closes any reused session.
    secureOptions: crypto.constants.SSL_OP_NO_TICKET,
    sessionTimeout: 0,
    sessionIdContext: crypto.randomBytes(16).toString('hex'),
    handshakeTimeout: 10_000,
  } as https.ServerOptions;
}

/** Where control keeps its own server certificate and key. */
export function serverCredentialFile(dataDir: string): string {
  return path.join(dataDir, 'pki', 'server.json');
}

/** Loads the persisted server credential, or issues one when it is missing, for different names or two thirds expired. */
export async function ensureServerCredential(
  pki: Pki,
  dir: string,
  names: ReturnType<typeof serverNames>,
  force = false,
): Promise<{ cert: string; key: string; renewed: boolean }> {
  const file = serverCredentialFile(dir);
  try {
    const saved = JSON.parse(await fs.readFile(file, 'utf8')) as {
      cert: string;
      key: string;
      names: string;
    };
    const x = new crypto.X509Certificate(saved.cert);
    const lifetime = Date.parse(x.validTo) - Date.parse(x.validFrom);
    const age = Date.now() - Date.parse(x.validFrom);
    const signedByCa = x.verify(new crypto.X509Certificate(pki.caPem).publicKey);
    if (!force && signedByCa && saved.names === namesKey(names) && age < (lifetime * 2) / 3)
      return { cert: saved.cert, key: saved.key, renewed: false };
  } catch {
    /* Missing or unreadable: issue a new one. */
  }
  const issued = await pki.issueServer(names);
  await writeFileDurable(
    file,
    JSON.stringify({ cert: issued.cert, key: issued.key, names: namesKey(names) }),
  );
  return { cert: issued.cert, key: issued.key, renewed: true };
}

/** `certificates`: the CA and control's server certificate are valid, with warnings ahead of expiry. */
export const controlDoctorChecks: ControlDoctorCheck[] = [
  {
    name: 'certificates',
    run: async ({ pki, dataDir }) => {
      const nowMs = Date.now();
      const ca = certificateExpiry(pki.caNotAfter, nowMs, EXPIRY_WARN_DAYS.ca);
      const saved = JSON.parse(await fs.readFile(serverCredentialFile(dataDir), 'utf8'));
      const server = certificateExpiry(
        new Date(new crypto.X509Certificate(saved.cert).validTo),
        nowMs,
        EXPIRY_WARN_DAYS.server,
      );
      const problems = [
        ...(ca.state === 'expired'
          ? ['the control CA has expired; see the CA-loss recovery runbook']
          : []),
        ...(server.state === 'expired' ? ['the control server certificate has expired'] : []),
      ];
      const warnings = [
        ...(ca.state === 'expiring'
          ? [
              `the control CA expires in ${ca.daysLeft} days; provision a new installation before then, since a CA cannot be rotated`,
            ]
          : []),
        ...(server.state === 'expiring'
          ? [`the server certificate expires in ${server.daysLeft} days and has not renewed`]
          : []),
        // An installation from before 5.0: it keeps working, and a new installation is how it moves to ML-DSA-65.
        ...(pki.algorithm === 'ecdsa-p256'
          ? [
              'the control CA signs with ECDSA P-256, which a future quantum computer can forge; provision a new installation to sign with ML-DSA-65 (see docs/cryptography.md)',
            ]
          : []),
      ];
      return {
        ok: problems.length === 0,
        algorithm: pki.algorithm,
        ca,
        server,
        ...(problems.length && { error: problems.join('; ') }),
        ...(warnings.length && { warnings }),
      };
    },
  },
];
