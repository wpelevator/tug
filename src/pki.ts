import 'reflect-metadata';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as x509 from '@peculiar/x509';

type CryptoKey = crypto.webcrypto.CryptoKey;
type CryptoKeyPair = crypto.webcrypto.CryptoKeyPair;
type KeyAlgorithm = { name: string; namedCurve?: string };
x509.cryptoProvider.set(crypto.webcrypto as never);

/**
 * The signature algorithms a tug CA and its certificates can use. ML-DSA-87 (FIPS 204, NIST level 5) is what a new
 * installation creates; ECDSA P-256 is what every installation before 5.0 created, and it keeps working until the
 * operator rotates the CA ([Cryptography](../docs/cryptography.md)). A certificate's key always uses the algorithm of
 * the CA that signs it, so one installation never mixes them outside a rotation.
 */
export const SIGNATURE_ALGORITHMS = ['ml-dsa-87', 'ecdsa-p256'] as const;
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];
export const DEFAULT_SIGNATURE_ALGORITHM: SignatureAlgorithm = 'ml-dsa-87';
export const isSignatureAlgorithm = (value: unknown): value is SignatureAlgorithm =>
  SIGNATURE_ALGORITHMS.includes(value as SignatureAlgorithm);
const PROFILES: Record<
  SignatureAlgorithm,
  { label: string; key: KeyAlgorithm; signing: { name: string; hash?: string } }
> = {
  'ml-dsa-87': { label: 'ML-DSA-87', key: { name: 'ML-DSA-87' }, signing: { name: 'ML-DSA-87' } },
  'ecdsa-p256': {
    label: 'ECDSA P-256',
    key: { name: 'ECDSA', namedCurve: 'P-256' },
    signing: { name: 'ECDSA', hash: 'SHA-256' },
  },
};
/** The display name of an algorithm, such as `ML-DSA-87`. */
export const algorithmLabel = (algorithm: SignatureAlgorithm): string => PROFILES[algorithm].label;

function algorithmOfKey(key: crypto.KeyObject): SignatureAlgorithm {
  if (key.asymmetricKeyType === 'ml-dsa-87') return 'ml-dsa-87';
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1')
    return 'ecdsa-p256';
  throw new Error(
    `unsupported key type ${key.asymmetricKeyType ?? 'unknown'}; tug uses ML-DSA-87 or ECDSA P-256`,
  );
}
/** The signature algorithm of a PEM private key. */
export const keyAlgorithm = (privateKeyPem: string): SignatureAlgorithm =>
  algorithmOfKey(crypto.createPrivateKey(privateKeyPem));
/** The algorithm of a certificate's key; for a CA certificate this is also the algorithm everything it signs uses. */
export const certificateAlgorithm = (certPem: string): SignatureAlgorithm =>
  algorithmOfKey(new crypto.X509Certificate(certPem).publicKey);
function csrAlgorithm(alg: KeyAlgorithm): SignatureAlgorithm | null {
  if (alg.name === 'ML-DSA-87') return 'ml-dsa-87';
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

/** Validates the shape and the HTTPS origin of an untrusted credential document, and that the key matches the certificate. */
export function parseCredential(value: unknown): Credential {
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
  assertKeyMatchesCertificate(credential.cert, credential.key);
  return credential;
}

/**
 * A credential from its file or environment text: the credential document, its base64url form, or the JSON that
 * `tug credential create` prints, whose `credential` field holds the base64url form (so the whole output can be
 * pasted as a CI secret).
 */
export function decodeCredential(text: string): Credential {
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
    return decodeCredential(wrapped);
  return parseCredential(parsed);
}

export function assertKeyMatchesCertificate(certPem: string, keyPem: string): void {
  const cert = new crypto.X509Certificate(certPem);
  const derived = crypto.createPublicKey(crypto.createPrivateKey(keyPem));
  if (!cert.checkPrivateKey(crypto.createPrivateKey(keyPem)) || !derived)
    throw new Error('certificate does not match the private key');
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
 * Returns the key hash and public key. ML-DSA-87 requests are about 7 KB of PEM, hence the 16 KiB bound.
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

/** One CA: its PEM certificate, parsed certificate, signing key and algorithm. */
interface CaMaterial {
  pem: string;
  cert: x509.X509Certificate;
  key: CryptoKey;
  algorithm: SignatureAlgorithm;
}

/** Which CA signs: the current one, or the one a rotation is retiring. */
export type CaRole = 'current' | 'legacy';

/** What clients and operators see of one CA. */
export interface CaSummary {
  algorithm: SignatureAlgorithm;
  fingerprint: string;
  notAfter: string;
  controlName: string;
}

const caFiles = (dir: string, base: 'ca' | 'ca-next' | 'legacy-ca') => ({
  key: path.join(dir, `${base}.key`),
  cert: path.join(dir, `${base}.crt`),
});
const readOptional = (file: string): Promise<string | null> =>
  fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
async function syncDir(dir: string): Promise<void> {
  const handle = await fs.open(dir, 'r').catch(() => null);
  if (!handle) return;
  await handle.sync().catch(() => {});
  await handle.close();
}

/**
 * Completes a CA rotation that was staged in `ca-next.*`. The stage is committed once `ca-next.crt` exists (it is written
 * after the key); the retiring CA is copied to `legacy-ca.*` before the stage is renamed over `ca.*`. Every step can be
 * repeated, so a crash at any point leaves either the old CA alone or both CAs in place, never a key without its
 * certificate.
 */
async function completeStagedRotation(dir: string): Promise<void> {
  const next = caFiles(dir, 'ca-next');
  const current = caFiles(dir, 'ca');
  const legacy = caFiles(dir, 'legacy-ca');
  const [stagedKey, stagedCert] = await Promise.all([
    readOptional(next.key),
    readOptional(next.cert),
  ]);
  if (stagedCert === null) {
    // An uncommitted stage: the rotation never happened.
    if (stagedKey !== null) await fs.rm(next.key, { force: true });
    return;
  }
  if (stagedKey !== null) {
    // The swap has not started, so ca.* is still the CA being retired.
    await writeFileDurable(legacy.key, await fs.readFile(current.key, 'utf8'), 0o600);
    await writeFileDurable(legacy.cert, await fs.readFile(current.cert, 'utf8'), 0o644);
    await fs.rename(next.key, current.key);
  }
  await fs.rename(next.cert, current.cert);
  await syncDir(dir);
}

async function loadCaMaterial(
  dir: string,
  base: 'ca' | 'legacy-ca',
  keyPem: string,
  certPem: string,
): Promise<CaMaterial> {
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
      `corrupt ${base === 'ca' ? 'CA' : 'legacy CA'} material in ${dir}: ${e instanceof Error ? e.message : String(e)}`,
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

const summarize = (ca: CaMaterial): CaSummary => ({
  algorithm: ca.algorithm,
  fingerprint: hashSpki(new Uint8Array(ca.cert.publicKey.rawData)),
  notAfter: ca.cert.notAfter.toISOString(),
  controlName: controlNameFromCa(ca.pem),
});

export class Pki {
  private readonly dir: string;
  private current: CaMaterial;
  private retiring: CaMaterial | null;

  private constructor(dir: string, current: CaMaterial, retiring: CaMaterial | null) {
    this.dir = dir;
    this.current = current;
    this.retiring = retiring;
  }

  /** The PEM of the CA that signs new certificates: the one new credentials pin. */
  get caPem(): string {
    return this.current.pem;
  }
  get algorithm(): SignatureAlgorithm {
    return this.current.algorithm;
  }
  get caNotAfter(): Date {
    return this.current.cert.notAfter;
  }
  get caFingerprint(): string {
    return hashSpki(new Uint8Array(this.current.cert.publicKey.rawData));
  }
  /** The current CA, and during a rotation the CA it replaces. */
  get summary(): { current: CaSummary; legacy: CaSummary | null } {
    return {
      current: summarize(this.current),
      legacy: this.retiring ? summarize(this.retiring) : null,
    };
  }
  /** Fingerprint of the CA being retired by a rotation in progress; null outside a rotation. */
  get legacyFingerprint(): string | null {
    return this.retiring ? hashSpki(new Uint8Array(this.retiring.cert.publicKey.rawData)) : null;
  }
  /** The CA being retired by a rotation in progress, as PEM; null outside a rotation. */
  get legacyPem(): string | null {
    return this.retiring?.pem ?? null;
  }
  /**
   * Every CA a client certificate may chain to: the current one, plus the retiring one during a rotation. A list, not one
   * concatenated PEM: Node refuses every client certificate when one PEM string mixes ML-DSA and ECDSA CAs.
   */
  get trustedCas(): string[] {
    return this.retiring ? [this.current.pem, this.retiring.pem] : [this.current.pem];
  }

  /**
   * Loads the CA from `dir`, creating one of `algorithm` only when `create` is set and no CA files exist. An interrupted
   * rotation is completed first. Corrupt or partial material fails closed.
   */
  static async load(
    dir: string,
    create: boolean,
    options: { algorithm?: SignatureAlgorithm } = {},
  ): Promise<Pki> {
    await completeStagedRotation(dir);
    const files = caFiles(dir, 'ca');
    const [key, cert] = await Promise.all([readOptional(files.key), readOptional(files.cert)]);
    if (key === null && cert === null) {
      if (!create)
        throw new Error(
          `control has existing state but its CA is missing from ${dir}; restore pki/ from a backup`,
        );
      const generated = await generateCa(options.algorithm ?? DEFAULT_SIGNATURE_ALGORITHM);
      await writeFileDurable(files.key, generated.key, 0o600);
      await writeFileDurable(files.cert, generated.cert, 0o644);
      return Pki.load(dir, false);
    }
    if (key === null || cert === null) throw new Error(`incomplete CA material in ${dir}`);
    const current = await loadCaMaterial(dir, 'ca', key, cert);
    const legacyFiles = caFiles(dir, 'legacy-ca');
    const [legacyKey, legacyCert] = await Promise.all([
      readOptional(legacyFiles.key),
      readOptional(legacyFiles.cert),
    ]);
    if (legacyKey === null && legacyCert !== null) {
      // Finishing a rotation removes the key first: a certificate alone is what an interrupted finish leaves.
      await fs.rm(legacyFiles.cert, { force: true });
      return new Pki(dir, current, null);
    }
    if (legacyKey !== null && legacyCert === null)
      throw new Error(`incomplete legacy CA material in ${dir}`);
    const retiring =
      legacyKey !== null && legacyCert !== null
        ? await loadCaMaterial(dir, 'legacy-ca', legacyKey, legacyCert)
        : null;
    return new Pki(dir, current, retiring);
  }

  /**
   * Starts a CA rotation: a new CA of `algorithm` signs from now on, and the current one becomes the legacy CA, still
   * trusted and still signing for the principals that hold its certificates until {@link finishRotation}.
   */
  async rotate(algorithm: SignatureAlgorithm = DEFAULT_SIGNATURE_ALGORITHM): Promise<void> {
    if (this.retiring) throw new Error('a CA rotation is already in progress; finish it first');
    const generated = await generateCa(algorithm);
    const next = caFiles(this.dir, 'ca-next');
    await writeFileDurable(next.key, generated.key, 0o600);
    await writeFileDurable(next.cert, generated.cert, 0o644);
    const loaded = await Pki.load(this.dir, false);
    this.current = loaded.current;
    this.retiring = loaded.retiring;
  }

  /** Ends a rotation: the legacy CA's files are deleted and nothing chained to it is trusted any more. */
  async finishRotation(): Promise<void> {
    if (!this.retiring) throw new Error('no CA rotation is in progress');
    const legacy = caFiles(this.dir, 'legacy-ca');
    await fs.rm(legacy.key, { force: true });
    await fs.rm(legacy.cert, { force: true });
    await syncDir(this.dir);
    this.retiring = null;
  }

  private ca(issuer: CaRole): CaMaterial {
    if (issuer === 'current') return this.current;
    if (!this.retiring) throw new Error('no CA rotation is in progress');
    return this.retiring;
  }

  /** Which of this control's CAs signed `certPem`, or null when neither did. */
  issuerOf(certPem: string | Buffer): CaRole | null {
    const cert = new crypto.X509Certificate(certPem);
    if (cert.verify(new crypto.X509Certificate(this.current.pem).publicKey)) return 'current';
    if (this.retiring && cert.verify(new crypto.X509Certificate(this.retiring.pem).publicKey))
      return 'legacy';
    return null;
  }

  /** Signs a leaf with an assigned profile. Requester-supplied subjects, SANs, validity and extensions are never used. */
  async signLeaf(options: {
    publicKey: CryptoKey;
    kind: 'client' | 'server';
    uri?: string;
    names?: SubjectNames;
    lifetimeMs: number;
    issuer?: CaRole;
  }): Promise<{ cert: string; notAfter: Date }> {
    const ca = this.ca(options.issuer ?? 'current');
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

  /**
   * Verifies a CSR and signs a client certificate naming `uri` for its key. The key must use the algorithm of the
   * signing CA: the current one, or the legacy one for a principal that renews before it rekeys.
   */
  async signClientCsr(
    csrPem: unknown,
    uri: string,
    lifetimeMs: number,
    issuer: CaRole = 'current',
  ) {
    const { keyHash, publicKey } = await verifyCsr(csrPem, this.ca(issuer).algorithm);
    const { cert, notAfter } = await this.signLeaf({
      publicKey,
      kind: 'client',
      uri,
      lifetimeMs,
      issuer,
    });
    return { cert, keyHash, notAfter };
  }

  /** A client keypair and certificate for `uri`, for credentials issued on control (operators, enrollment keys, root). */
  async issueClient(uri: string, lifetimeMs: number, url: string) {
    const keys = await generateKeyPair(this.current.algorithm);
    const { cert, notAfter } = await this.signLeaf({
      publicKey: keys.publicKey,
      kind: 'client',
      uri,
      lifetimeMs,
    });
    const credential: Credential = { v: 1, url, ca: this.caPem, cert, key: keys.privateKeyPem };
    return { credential, keyHash: certKeyHash(cert), notAfter };
  }

  /** The generated name of the current CA, which clients pinning it verify the server by. */
  get controlName(): string {
    return controlNameFromCa(this.caPem);
  }

  /**
   * The server certificate always carries the generated control name of its issuing CA, plus the given addresses.
   * During a rotation control holds one for each CA and serves the one whose name the client asks for.
   */
  async issueServer(addresses: SubjectNames, issuer: CaRole = 'current') {
    const ca = this.ca(issuer);
    const names: SubjectNames = {
      dns: [controlNameFromCa(ca.pem), ...addresses.dns],
      ip: addresses.ip,
    };
    const keys = await generateKeyPair(ca.algorithm);
    const { cert, notAfter } = await this.signLeaf({
      publicKey: keys.publicKey,
      kind: 'server',
      names,
      lifetimeMs: SERVER_LIFETIME_MS,
      issuer,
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

/**
 * TLS client options pinned to the credential's CA. The server is verified by its generated control name, never by the
 * address the connection goes to, so an address override (a tunnel, a private IP, a moved host) keeps full verification.
 */
export function clientTlsOptions(credential: Credential): tls.ConnectionOptions {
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
