import 'reflect-metadata';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as x509 from '@peculiar/x509';
import type { ConnectionDoctorCheck, LocalCheckResult, LocalDoctorCheck } from './doctor.ts';

type CryptoKey = crypto.webcrypto.CryptoKey;
type CryptoKeyPair = crypto.webcrypto.CryptoKeyPair;
type KeyAlgorithm = { name: string; namedCurve?: string };
x509.cryptoProvider.set(crypto.webcrypto as never);

/**
 * The signature algorithms a tug CA and its certificates can use. ML-DSA-65 (FIPS 204, NIST level 3) is what a new
 * installation creates; ECDSA P-256 is what every installation before 5.0 created, and it keeps working until the
 * installation is provisioned again ([Cryptography](../docs/cryptography.md)). A certificate's key always uses the
 * algorithm of the CA that signs it, so one installation never mixes them.
 */
export const SIGNATURE_ALGORITHMS = ['ml-dsa-65', 'ecdsa-p256'] as const;
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];
export const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = 'ml-dsa-65';
export const isSignatureAlgorithm = (value: unknown): value is SignatureAlgorithm =>
  SIGNATURE_ALGORITHMS.includes(value as SignatureAlgorithm);
const PROFILES: Record<
  SignatureAlgorithm,
  { label: string; key: KeyAlgorithm; signing: { name: string; hash?: string } }
> = {
  'ml-dsa-65': { label: 'ML-DSA-65', key: { name: 'ML-DSA-65' }, signing: { name: 'ML-DSA-65' } },
  'ecdsa-p256': {
    label: 'ECDSA P-256',
    key: { name: 'ECDSA', namedCurve: 'P-256' },
    signing: { name: 'ECDSA', hash: 'SHA-256' },
  },
};
/** The display name of an algorithm, such as `ML-DSA-65`. */
export const algorithmLabel = (algorithm: SignatureAlgorithm): string => PROFILES[algorithm].label;

/**
 * A runtime whose crypto cannot use ML-DSA keys and certificates: a Node.js older than 24.7, or one linked to an OpenSSL
 * older than 3.5, such as a distribution's package. It is raised where key material is first needed (connecting to
 * control, reading a key's algorithm), so every command that does not touch an ML-DSA control keeps working.
 */
export class RuntimeSupportError extends Error {}

let mlDsaSupport: boolean | undefined;
/** Whether this runtime can generate and identify ML-DSA-65 keys. Probed once, on first need. */
export function runtimeSupportsMlDsa(): boolean {
  if (mlDsaSupport === undefined)
    try {
      mlDsaSupport =
        crypto.generateKeyPairSync('ml-dsa-65' as never).publicKey.asymmetricKeyType ===
        'ml-dsa-65';
    } catch {
      mlDsaSupport = false;
    }
  return mlDsaSupport;
}

/** The error for key material this runtime cannot read: a plain remedy on a runtime without ML-DSA, else `error` itself. */
export function explainKeyError(error: unknown, supported: boolean): unknown {
  if (supported) return error;
  return new RuntimeSupportError(
    `this runtime (Node.js ${process.versions.node}, OpenSSL ${process.versions.openssl}) cannot use the ML-DSA keys and certificates of control's CA; run tug on Node.js 24.19 or newer from nodejs.org, whose OpenSSL 3.5 supports them`,
    { cause: error },
  );
}

/** Reads key material, turning a failure on a runtime without ML-DSA into a {@link RuntimeSupportError}. */
function readingKeys<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw explainKeyError(e, runtimeSupportsMlDsa());
  }
}

/** The algorithm of a parsed key. A runtime that parses an ML-DSA key without knowing its type reports none. */
export function algorithmOfKey(
  key: Pick<crypto.KeyObject, 'asymmetricKeyType' | 'asymmetricKeyDetails'>,
  supported: () => boolean = runtimeSupportsMlDsa,
): SignatureAlgorithm {
  if (key.asymmetricKeyType === 'ml-dsa-65') return 'ml-dsa-65';
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1')
    return 'ecdsa-p256';
  const unsupported = new Error(
    `unsupported key type ${key.asymmetricKeyType ?? 'unknown'}; tug uses ML-DSA-65 or ECDSA P-256`,
  );
  throw key.asymmetricKeyType === undefined
    ? explainKeyError(unsupported, supported())
    : unsupported;
}
/** The signature algorithm of a PEM private key. */
export const keyAlgorithm = (privateKeyPem: string): SignatureAlgorithm =>
  algorithmOfKey(readingKeys(() => crypto.createPrivateKey(privateKeyPem)));
/** The algorithm of a certificate's key; for a CA certificate this is also the algorithm everything it signs uses. */
export const certificateAlgorithm = (certPem: string): SignatureAlgorithm =>
  algorithmOfKey(readingKeys(() => new crypto.X509Certificate(certPem).publicKey));
function csrAlgorithm(alg: KeyAlgorithm): SignatureAlgorithm | null {
  if (alg.name === 'ML-DSA-65') return 'ml-dsa-65';
  if (alg.name === 'ECDSA' && alg.namedCurve === 'P-256') return 'ecdsa-p256';
  return null;
}
const MINUTE = 60_000;
const DAY = 86_400_000;
/** `notBefore` is back-dated so a host whose clock runs slightly slow can still install and renew. */
export const BACKDATE_MS = 5 * MINUTE;
export const CA_LIFETIME_MS = 3650 * DAY;
export const SERVER_LIFETIME_MS = 90 * DAY;
export const NODE_LIFETIME_MS = 90 * DAY;
export const OPERATOR_MAX_LIFETIME_MS = 365 * DAY;
export const ENROLL_DEFAULT_TTL_MS = 60 * MINUTE;

export type IdentityClass = 'node' | 'operator' | 'enroll';
const IDENTITY_URI = /^tug:(node|operator|enroll):([A-Za-z0-9_.-]+)$/;
export const identityUri = (klass: IdentityClass, id: string): string => `tug:${klass}:${id}`;
export function parseIdentityUri(uri: string): { klass: IdentityClass; id: string } | null {
  const m = IDENTITY_URI.exec(uri);
  return m ? { klass: m[1] as IdentityClass, id: m[2] } : null;
}

/** Everything a client needs to reach control: the public URL, the CA to trust and its own certificate and key. */
export interface Credential {
  v: 1;
  url: string;
  ca: string;
  cert: string;
  key: string;
}

export const encodeCredential = (credential: Credential): string =>
  Buffer.from(JSON.stringify(credential)).toString('base64url');

/**
 * Validates the shape and the HTTPS origin of an untrusted credential document, and that the key matches the certificate.
 * `verifyKey: false` skips the key check, for a runtime that cannot read the key: {@link clientTlsOptions} raises the
 * {@link RuntimeSupportError} when the credential is used.
 */
export function parseCredential(value: unknown, options: { verifyKey?: boolean } = {}): Credential {
  if (!value || typeof value !== 'object') throw new Error('credential must be a JSON object');
  const c = value as Record<string, unknown>;
  if (c.v !== 1) throw new Error('credential version must be 1');
  for (const field of ['url', 'ca', 'cert', 'key'] as const)
    if (typeof c[field] !== 'string' || !c[field])
      throw new Error(`credential is missing ${field}`);
  const url = new URL(c.url as string);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('credential url must be a credential-free https origin');
  if (url.pathname !== '/') throw new Error('credential url must be an origin without a path');
  const credential = c as unknown as Credential;
  if (options.verifyKey !== false) assertKeyMatchesCertificate(credential.cert, credential.key);
  return credential;
}

/**
 * A credential from its file or environment text: the credential document, its base64url form, or the JSON that
 * `tug credential create` prints, whose `credential` field holds the base64url form (so the whole output can be
 * pasted as a CI secret).
 */
export function decodeCredential(text: string, options: { verifyKey?: boolean } = {}): Credential {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64url').toString('utf8'),
    );
  } catch (e) {
    throw new Error('credential is not valid JSON or base64url-encoded JSON', { cause: e });
  }
  const wrapped = (parsed as { credential?: unknown } | null)?.credential;
  if (typeof wrapped === 'string' && !('cert' in (parsed as object)))
    return decodeCredential(wrapped, options);
  return parseCredential(parsed, options);
}

export function assertKeyMatchesCertificate(certPem: string, keyPem: string): void {
  const matches = readingKeys(() =>
    new crypto.X509Certificate(certPem).checkPrivateKey(crypto.createPrivateKey(keyPem)),
  );
  if (!matches) throw new Error('certificate does not match the private key');
}

/** SHA-256 of the DER SubjectPublicKeyInfo: the identity a principal is authorized by. */
export const hashSpki = (spki: Uint8Array | Buffer): string =>
  crypto.createHash('sha256').update(spki).digest('hex');
export const certKeyHash = (certPem: string): string =>
  hashSpki(new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' }));

/** Durable write: temporary file in the same directory, flushed, renamed over the target, directory flushed. */
export interface PersistHooks {
  /** Called after the temporary file is flushed and before the rename. Tests throw here to simulate a crash. */
  afterFlush?: () => void;
  /** Called after the rename and before the directory flush. */
  afterRename?: () => void;
}
export async function writeFileDurable(
  file: string,
  content: string,
  mode = 0o600,
  hooks: PersistHooks = {},
): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const handle = await fs.open(tmp, 'w', mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    hooks.afterFlush?.();
    await fs.rename(tmp, file);
  } catch (e) {
    // A crash leaves the temporary file behind; a failed write must not.
    await fs.rm(tmp, { force: true });
    throw e;
  }
  hooks.afterRename?.();
  const dirHandle = await fs.open(dir, 'r').catch(() => null);
  if (dirHandle) {
    await dirHandle.sync().catch(() => {});
    await dirHandle.close();
  }
}

export interface KeyPair {
  privateKeyPem: string;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

export async function generateKeyPair(
  algorithm: SignatureAlgorithm = DEFAULT_SIGNATURE_ALGORITHM,
): Promise<KeyPair> {
  const keys = (await crypto.webcrypto.subtle.generateKey(PROFILES[algorithm].key, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const pkcs8 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  return {
    privateKeyPem: toPem(pkcs8, 'PRIVATE KEY'),
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
  };
}

/** Imports a PEM private key of either algorithm, with its public half and the algorithm it uses. */
export async function importPrivateKey(
  pem: string,
): Promise<CryptoKeyPair & { algorithm: SignatureAlgorithm }> {
  const key = crypto.createPrivateKey(pem);
  const algorithm = algorithmOfKey(key);
  const alg = PROFILES[algorithm].key;
  const privateKey = await crypto.webcrypto.subtle.importKey(
    'pkcs8',
    key.export({ type: 'pkcs8', format: 'der' }),
    alg,
    true,
    ['sign'],
  );
  const publicKey = await crypto.webcrypto.subtle.importKey(
    'spki',
    crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }),
    alg,
    true,
    ['verify'],
  );
  return { privateKey, publicKey, algorithm };
}

const toPem = (der: Buffer, label: string): string =>
  `-----BEGIN ${label}-----\n${der
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd()}\n-----END ${label}-----\n`;

/** A PEM CSR for the key, signed with its own algorithm; the requester's subject is irrelevant because control assigns identities. */
export async function createCsr(privateKeyPem: string): Promise<string> {
  const { algorithm, ...keys } = await importPrivateKey(privateKeyPem);
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=tug',
    keys,
    signingAlgorithm: PROFILES[algorithm].signing,
  });
  return csr.toString('pem');
}

/** A certificate request control refuses: the requester's fault, so control answers 400. */
export class CsrError extends Error {
  readonly status = 400;
}

/**
 * Parses a CSR, verifies its signature and requires a key of `algorithm`, the algorithm of the CA that will sign it.
 * Returns the key hash and public key. ML-DSA-65 requests are about 5 KB of PEM, hence the 16 KiB bound.
 */
export async function verifyCsr(
  csrPem: unknown,
  algorithm: SignatureAlgorithm,
): Promise<{ keyHash: string; publicKey: CryptoKey }> {
  if (typeof csrPem !== 'string' || csrPem.length > 16384)
    throw new CsrError('csr must be a PEM string');
  let csr: x509.Pkcs10CertificateRequest;
  try {
    csr = new x509.Pkcs10CertificateRequest(csrPem);
  } catch (e) {
    throw new CsrError('csr is not a valid PKCS#10 request', { cause: e });
  }
  if (!(await csr.verify())) throw new CsrError('csr signature is invalid');
  if (csrAlgorithm(csr.publicKey.algorithm as KeyAlgorithm) !== algorithm)
    throw new CsrError(
      `csr key must be ${algorithmLabel(algorithm)}, the algorithm of control's CA`,
    );
  return {
    keyHash: hashSpki(new Uint8Array(csr.publicKey.rawData)),
    publicKey: await csr.publicKey.export(PROFILES[algorithm].key, ['verify']),
  };
}

const serial = (): string => `0${crypto.randomBytes(15).toString('hex')}`;

export interface SubjectNames {
  dns: string[];
  ip: string[];
}
/** The DNS names and IP addresses a server certificate covers, from the public URL plus optional extras. */
export function serverNames(controlUrl: string, extras: string[] = []): SubjectNames {
  const names: SubjectNames = { dns: [], ip: [] };
  const host = new URL(controlUrl).hostname.replace(/^\[|\]$/g, '');
  for (const entry of [host, ...extras.map((e) => e.trim()).filter(Boolean)]) {
    const bucket = net.isIP(entry) ? names.ip : names.dns;
    if (!bucket.includes(entry)) bucket.push(entry);
  }
  return names;
}
export const namesKey = (names: SubjectNames): string =>
  JSON.stringify([[...names.dns].sort(), [...names.ip].sort()]);

/** The CA: its PEM certificate, parsed certificate, signing key and algorithm. */
interface CaMaterial {
  pem: string;
  cert: x509.X509Certificate;
  key: CryptoKey;
  algorithm: SignatureAlgorithm;
}

const readOptional = (file: string): Promise<string | null> =>
  fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });

async function loadCaMaterial(dir: string, keyPem: string, certPem: string): Promise<CaMaterial> {
  try {
    const cert = new x509.X509Certificate(certPem);
    const { privateKey, publicKey, algorithm } = await importPrivateKey(keyPem);
    const same =
      hashSpki(new Uint8Array(cert.publicKey.rawData)) ===
      hashSpki(Buffer.from(await crypto.webcrypto.subtle.exportKey('spki', publicKey)));
    if (!same) throw new Error('CA key does not match the CA certificate');
    return { pem: certPem, cert, key: privateKey, algorithm };
  } catch (e) {
    throw new Error(
      `corrupt CA material in ${dir}: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
}

/** A new self-signed CA of `algorithm`, as PEM key and certificate. */
async function generateCa(algorithm: SignatureAlgorithm): Promise<{ key: string; cert: string }> {
  const keys = (await crypto.webcrypto.subtle.generateKey(PROFILES[algorithm].key, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: 'CN=Tug CA',
    notBefore: new Date(now - BACKDATE_MS),
    notAfter: new Date(now + CA_LIFETIME_MS),
    signingAlgorithm: PROFILES[algorithm].signing,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true,
      ),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  const pkcs8 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  return { key: toPem(pkcs8, 'PRIVATE KEY'), cert: cert.toString('pem') };
}

export class Pki {
  private readonly ca: CaMaterial;

  private constructor(ca: CaMaterial) {
    this.ca = ca;
  }

  get caPem(): string {
    return this.ca.pem;
  }
  /** The algorithm of the CA, which every certificate it signs also uses. */
  get algorithm(): SignatureAlgorithm {
    return this.ca.algorithm;
  }
  get caNotAfter(): Date {
    return this.ca.cert.notAfter;
  }
  get caFingerprint(): string {
    return hashSpki(new Uint8Array(this.ca.cert.publicKey.rawData));
  }

  /**
   * Loads the CA from `dir`, creating one of `algorithm` only when `create` is set and no CA files exist. Corrupt or
   * partial material fails closed. An existing CA keeps its algorithm: a control from before 5.0 keeps signing with ECDSA
   * P-256 until the installation is provisioned again.
   */
  static async load(
    dir: string,
    create: boolean,
    options: { algorithm?: SignatureAlgorithm } = {},
  ): Promise<Pki> {
    const keyFile = path.join(dir, 'ca.key');
    const certFile = path.join(dir, 'ca.crt');
    const [key, cert] = await Promise.all([readOptional(keyFile), readOptional(certFile)]);
    if (key === null && cert === null) {
      if (!create)
        throw new Error(
          `control has existing state but its CA is missing from ${dir}; restore pki/ from a backup`,
        );
      const generated = await generateCa(options.algorithm ?? DEFAULT_SIGNATURE_ALGORITHM);
      await writeFileDurable(keyFile, generated.key, 0o600);
      await writeFileDurable(certFile, generated.cert, 0o644);
      return Pki.load(dir, false);
    }
    if (key === null || cert === null) throw new Error(`incomplete CA material in ${dir}`);
    return new Pki(await loadCaMaterial(dir, key, cert));
  }

  /** Signs a leaf with an assigned profile. Requester-supplied subjects, SANs, validity and extensions are never used. */
  async signLeaf(options: {
    publicKey: CryptoKey;
    kind: 'client' | 'server';
    uri?: string;
    names?: SubjectNames;
    lifetimeMs: number;
  }): Promise<{ cert: string; notAfter: Date }> {
    const ca = this.ca;
    const now = Date.now();
    const notAfter = new Date(Math.min(now + options.lifetimeMs, ca.cert.notAfter.getTime()));
    const san: x509.JsonGeneralName[] = [];
    if (options.uri) san.push({ type: 'url', value: options.uri });
    for (const dns of options.names?.dns ?? []) san.push({ type: 'dns', value: dns });
    for (const ip of options.names?.ip ?? []) san.push({ type: 'ip', value: ip });
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serial(),
      subject: options.kind === 'server' ? 'CN=tug-control' : 'CN=tug-client',
      issuer: ca.cert.subject,
      notBefore: new Date(now - BACKDATE_MS),
      notAfter,
      signingAlgorithm: PROFILES[ca.algorithm].signing,
      publicKey: options.publicKey,
      signingKey: ca.key,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension(
          [
            options.kind === 'server'
              ? x509.ExtendedKeyUsage.serverAuth
              : x509.ExtendedKeyUsage.clientAuth,
          ],
          true,
        ),
        new x509.SubjectAlternativeNameExtension(san, false),
        await x509.AuthorityKeyIdentifierExtension.create(ca.cert, false),
      ],
    });
    return { cert: cert.toString('pem'), notAfter };
  }

  /** Verifies a CSR, which must carry a key of the CA's algorithm, and signs a client certificate naming `uri` for it. */
  async signClientCsr(csrPem: unknown, uri: string, lifetimeMs: number) {
    const { keyHash, publicKey } = await verifyCsr(csrPem, this.ca.algorithm);
    const { cert, notAfter } = await this.signLeaf({ publicKey, kind: 'client', uri, lifetimeMs });
    return { cert, keyHash, notAfter };
  }

  /** A client keypair and certificate for `uri`, for credentials issued on control (operators, enrollment keys, root). */
  async issueClient(uri: string, lifetimeMs: number, url: string) {
    const keys = await generateKeyPair(this.ca.algorithm);
    const { cert, notAfter } = await this.signLeaf({
      publicKey: keys.publicKey,
      kind: 'client',
      uri,
      lifetimeMs,
    });
    const credential: Credential = { v: 1, url, ca: this.caPem, cert, key: keys.privateKeyPem };
    return { credential, keyHash: certKeyHash(cert), notAfter };
  }

  get controlName(): string {
    return controlNameFromCa(this.caPem);
  }

  /** The server certificate always carries the generated control name, plus the given addresses. */
  async issueServer(addresses: SubjectNames) {
    const names: SubjectNames = {
      dns: [this.controlName, ...addresses.dns],
      ip: addresses.ip,
    };
    const keys = await generateKeyPair(this.ca.algorithm);
    const { cert, notAfter } = await this.signLeaf({
      publicKey: keys.publicKey,
      kind: 'server',
      names,
      lifetimeMs: SERVER_LIFETIME_MS,
    });
    return { cert, key: keys.privateKeyPem, notAfter };
  }
}

/** Checks that a certificate chains to `ca`, names `uri` and is bound to the key. Used by the agent before installing. */
export function validateInstalledCertificate(options: {
  cert: string;
  ca: string;
  keyPem: string;
  uri: string;
}): void {
  const cert = new crypto.X509Certificate(options.cert);
  if (!cert.verify(new crypto.X509Certificate(options.ca).publicKey))
    throw new Error('certificate is not signed by the supplied CA');
  if (!cert.checkPrivateKey(crypto.createPrivateKey(options.keyPem)))
    throw new Error('certificate does not match the pending private key');
  if (!(cert.subjectAltName ?? '').split(/,\s*/).includes(`URI:${options.uri}`))
    throw new Error(`certificate does not name ${options.uri}`);
}

/**
 * The generated name control answers to, derived from its CA key: stable for the life of the CA and independent of any
 * address. Control puts it in its server certificate and clients recompute it from the CA they pin, so moving control to
 * another IP or DNS name needs no new credentials.
 */
export function controlNameFromCa(caPem: string): string {
  const spki = new crypto.X509Certificate(caPem).publicKey.export({ type: 'spki', format: 'der' });
  return `control-${hashSpki(spki).slice(0, 12)}.tug`;
}

/**
 * The hybrid post-quantum key exchange group: X25519 and ML-KEM-768 combined, so a recorded session stays secret unless
 * both are broken. Recorded traffic to control carries secrets, credentials and images, which makes key exchange the
 * part of the mTLS port exposed to harvest-now-decrypt-later. tug sets no `ecdhCurve`: OpenSSL 3.5 offers and prefers
 * this group by default on both sides, and `engines.node` requires Node 24.19, which bundles OpenSSL 3.5 and reports the
 * negotiated group. A runtime with an older OpenSSL (a Node build linked to a distribution's OpenSSL 3.0, say) silently
 * falls back to classical X25519 or P-256, which is what `tug doctor` reports.
 */
export const HYBRID_KEY_EXCHANGE = 'X25519MLKEM768';

/** The port an `https:` URL names, or 443, as undici and the transport dial it: a URL that names 443 has an empty `port`. */
export const tlsPort = (url: URL): number => Number(url.port) || 443;

/** Whether the running runtime's TLS stack can negotiate {@link HYBRID_KEY_EXCHANGE}. */
export function supportsHybridKeyExchange(): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: HYBRID_KEY_EXCHANGE });
    return true;
  } catch {
    return false;
  }
}

/** The Node.js and OpenSSL versions of the running TLS stack, for messages about key exchange. */
export const tlsRuntimeVersions = (): { node: string; openssl: string } => ({
  node: process.versions.node,
  openssl: process.versions.openssl,
});

/**
 * The key exchange group a client connection negotiated, such as `X25519MLKEM768` or `X25519`. Null when the runtime does
 * not say: Node reports hybrid groups from 24.19, and a server-side socket reports nothing.
 */
export function negotiatedGroup(socket: tls.TLSSocket): string | null {
  return (socket.getEphemeralKeyInfo() as { name?: string } | null)?.name ?? null;
}

/**
 * Opens one fully verified mTLS connection to control and returns the key exchange group it negotiated. `connectUrl`
 * changes only where the TCP connection goes, as in {@link clientTlsOptions}.
 */
export function probeKeyExchange(
  credential: Credential,
  connectUrl?: string,
  timeoutMs = 10_000,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const url = new URL(connectUrl ?? credential.url);
    const socket = tls.connect({
      ...clientTlsOptions(credential),
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: tlsPort(url),
    });
    socket.setTimeout(timeoutMs, () =>
      socket.destroy(new Error(`no TLS answer from ${url.origin}`)),
    );
    socket.on('secureConnect', () => {
      const group = negotiatedGroup(socket);
      socket.end();
      resolve(group);
    });
    socket.on('error', reject);
  });
}

/** Credentials whose keys this runtime has read and matched; weak, so a renewed credential's predecessor is collected. */
const usableCredentials = new WeakSet<Credential>();

/**
 * TLS client options pinned to the credential's CA. The server is verified by its generated control name, never by the
 * address the connection goes to, so an address override (a tunnel, a private IP, a moved host) keeps full verification.
 */
export function clientTlsOptions(credential: Credential): tls.ConnectionOptions {
  // Where every connection to control starts: a runtime that cannot use this credential's keys fails here, in plain words.
  // A credential that passed once keeps passing for the life of the process: the runtime and the key do not change.
  if (!usableCredentials.has(credential)) {
    certificateAlgorithm(credential.ca);
    assertKeyMatchesCertificate(credential.cert, credential.key);
    usableCredentials.add(credential);
  }
  const name = controlNameFromCa(credential.ca);
  return {
    ca: credential.ca,
    cert: credential.cert,
    key: credential.key,
    minVersion: 'TLSv1.3',
    servername: name,
    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(name, cert),
  };
}

/** SHA-256 fingerprint of a PEM certificate, the same value OpenSSL's `-fingerprint -sha256` prints. */
export function fingerprintPem(certPem: string): string {
  return new crypto.X509Certificate(certPem).fingerprint256;
}

/** TLS error codes that mean the peer's server chain fails verification against the credential's CA. */
const CA_TRUST_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_LOCAL_ISSUER',
]);

/** Map an error to its CA-trust failure code, also by text, since transports surface the chain error variably. */
export function caTrustCode(error: unknown): string | null {
  // Wrappers add their own layer between the caller and the TLS error, so walk the whole cause chain. Guard against
  // cause cycles; deliver the code verbatim when named, the text fallback when a transport loses the code.
  for (let e: unknown = error, depth = 0; e && depth < 8; depth++) {
    const cand = e as { code?: string; message?: string; cause?: unknown };
    if (cand.code && CA_TRUST_CODES.has(cand.code)) return cand.code;
    if (
      cand.message &&
      (/self[- ]signed certificate/i.test(cand.message) ||
        /unable to verify the first certificate/i.test(cand.message) ||
        /unable to get local issuer certificate/i.test(cand.message))
    )
      return 'CA verification declined';
    if (cand.cause === e) break;
    e = cand.cause;
  }
  return null;
}

/** The actionable message for a credential signed by a different control CA than the one that issued the server certificate. */
export function describeCaMismatch(credential: Credential, base: string): string {
  return (
    `the control at ${base} did not present a certificate signed by this credential's CA ` +
    `(this credential trusts ${fingerprintPem(credential.ca)}); ` +
    're-run `tug init` with the credential matching the deployed control, or redeploy that control'
  );
}

/**
 * The server certificate control presents, fetched with the credential's client identity but without trusting the
 * credential's CA. Diagnostic only: this is how `tug doctor` can name both sides of a trust mismatch in one line.
 */
export function probeServerCertificate(
  credential: Credential,
  timeoutMs = 10_000,
): Promise<{ leafFingerprint: string; issuer: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(credential.url);
    const socket = tls.connect({
      host: url.hostname,
      port: tlsPort(url),
      servername: controlNameFromCa(credential.ca),
      ca: credential.ca,
      cert: credential.cert,
      key: credential.key,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
    });
    socket.setTimeout(timeoutMs, () =>
      socket.destroy(new Error(`no TLS answer from ${url.origin}`)),
    );
    socket.on('secureConnect', () => {
      const cert = socket.getPeerCertificate(false);
      const issuer = socket.getPeerCertificate(true).issuer;
      socket.end();
      resolve({
        leafFingerprint: cert?.fingerprint256 ?? 'no certificate presented',
        issuer: issuer
          ? `${Array.isArray(issuer.CN) ? issuer.CN[0] : (issuer.CN ?? 'no CN')}`
          : 'unknown issuer',
      });
    });
    socket.on('error', reject);
  });
}

/** The peer identity presented on a TLS socket, or null when none can be established. */
export function peerIdentity(socket: tls.TLSSocket): {
  uri: string;
  keyHash: string;
  notAfter: number;
} | null {
  if (!socket.authorized) return null;
  const peer = socket.getPeerCertificate(false);
  if (!peer || !peer.raw) return null;
  const x = new crypto.X509Certificate(peer.raw);
  const uri = (x.subjectAltName ?? '')
    .split(/,\s*/)
    .map((s) => s.trim())
    .find((s) => s.startsWith('URI:'))
    ?.slice(4);
  if (!uri) return null;
  const notAfter = Date.parse(x.validTo);
  if (!(notAfter > Date.now()) || !(Date.parse(x.validFrom) <= Date.now() + 60_000)) return null;
  return {
    uri,
    keyHash: hashSpki(x.publicKey.export({ type: 'spki', format: 'der' })),
    notAfter,
  };
}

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
export const localDoctorChecks: LocalDoctorCheck[] = [
  {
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
  },
];

/** Why the CLI could not read control's diagnostics, when the cause is this runtime or the CA the credential pins. */
export const connectionDoctorChecks: ConnectionDoctorCheck[] = [
  {
    // A runtime without ML-DSA reaches no ML-DSA control: report it with the local checks rather than stop.
    name: 'control_connection',
    explain: async (error) =>
      error instanceof RuntimeSupportError ? { ok: false, error: error.message } : null,
  },
  {
    // Name both fingerprints on a trust mismatch, so the operator can compare the credential with the server in one look.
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
  },
];
