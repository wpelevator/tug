import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_SIGNATURE_ALGORITHM,
  createCsr,
  generateKeyPair,
  identityUri,
  keyAlgorithm,
  parseCredential,
  validateInstalledCertificate,
  writeFileDurable,
} from '../pki.ts';
import type { Credential, PersistHooks, SignatureAlgorithm } from '../pki.ts';
import type { IdentityResponse } from '../protocol.ts';

/** The agent's persisted identity: the common credential plus the node it names. */
export interface AgentDocument extends Credential {
  nodeId: string;
  nodeName: string;
}
interface PendingDocument {
  v: 1;
  key: string;
}

export const agentFile = (stateDir: string) => path.join(stateDir, 'agent.json');
export const pendingFile = (stateDir: string) => path.join(stateDir, 'agent-pending.json');

const NO_AGENT_IDENTITY =
  'this node has no identity: run `tug node add`, `tug node enroll` or `tug node repair` from an operator lifecycle';

async function readJson(file: string): Promise<unknown | null> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is corrupt; run \`tug node repair\` to replace this node's identity`, {
      cause: e,
    });
  }
}

export async function loadAgentDocument(stateDir: string): Promise<AgentDocument | null> {
  const raw = await readJson(agentFile(stateDir));
  if (raw === null) return null;
  try {
    const credential = parseCredential(raw);
    const { nodeId, nodeName } = raw as Record<string, unknown>;
    if (typeof nodeId !== 'string' || typeof nodeName !== 'string')
      throw new Error('missing node identity');
    return { ...credential, nodeId, nodeName };
  } catch (e) {
    throw new Error(
      `${agentFile(stateDir)} is invalid (${e instanceof Error ? e.message : String(e)}); run \`tug node repair\``,
      { cause: e },
    );
  }
}

/** The pending key when it uses `algorithm`, else a new one of `algorithm` saved first. */
async function pendingKey(stateDir: string, algorithm: SignatureAlgorithm): Promise<string> {
  const existing = (await readJson(pendingFile(stateDir))) as PendingDocument | null;
  if (existing?.key && keyAlgorithm(existing.key) === algorithm) return existing.key;
  const keys = await generateKeyPair(algorithm);
  await writeFileDurable(pendingFile(stateDir), JSON.stringify({ v: 1, key: keys.privateKeyPem }));
  return keys.privateKeyPem;
}

/**
 * `agent identity`: reuse or generate the pending key and return its CSR. Safe to repeat.
 *
 * `current` names the node an operator is (re-)adding on this host. When the host is already enrolled as that node,
 * the CSR is made from the installed key, so control sees the same key and treats the request as an idempotent retry:
 * this is what lets `node add` upgrade an enrolled agent in place. The installed key becomes the pending key, which is
 * what `install-cert` validates the response against. An agent enrolled as another node is refused, because a second
 * node must never share its key. Without `current`, or on a host with no installed identity, a pending key is
 * generated as before, and `node replace` therefore rotates the key.
 *
 * `algorithm` is the algorithm of control's CA, which a new key must use. An installed key of another algorithm belongs
 * to another installation (a host enrolled with a P-256 control and now added to an ML-DSA-65 one), so it is not
 * reused and the host gets a new key. Without `algorithm` (a CLI from before 5.0), the installed key is reused as before.
 */
export async function agentIdentityCsr(
  stateDir: string,
  options: { current?: string; algorithm?: SignatureAlgorithm } = {},
): Promise<string> {
  if (options.current !== undefined) {
    const installed = await loadAgentDocument(stateDir);
    if (installed) {
      const sameInstallation =
        options.algorithm === undefined || keyAlgorithm(installed.key) === options.algorithm;
      // Checked first whatever the algorithm: adding a host under another name must never silently take it over.
      if (installed.nodeName !== options.current)
        throw new Error(
          sameInstallation
            ? `this host is enrolled as node ${installed.nodeName}, not ${options.current}; use \`tug node replace ${installed.nodeName}\` to re-enroll it, or remove that node first`
            : `this host is enrolled as node ${installed.nodeName} with another installation, not ${options.current}; add it as ${installed.nodeName}, or remove it from that installation first (\`tug node remove ${installed.nodeName} --teardown\`)`,
        );
      if (sameInstallation) {
        await writeFileDurable(pendingFile(stateDir), JSON.stringify({ v: 1, key: installed.key }));
        return createCsr(installed.key);
      }
    }
  }
  return createCsr(await pendingKey(stateDir, options.algorithm ?? DEFAULT_SIGNATURE_ALGORITHM));
}

/** Validates an identity response against the pending key and durably installs it as the agent document. */
export async function installIdentity(
  stateDir: string,
  response: IdentityResponse,
  hooks: PersistHooks = {},
): Promise<AgentDocument> {
  const pending = (await readJson(pendingFile(stateDir))) as PendingDocument | null;
  if (!pending?.key) throw new Error('no pending key: run `agent identity` first');
  validateInstalledCertificate({
    cert: response.certificate,
    ca: response.ca,
    keyPem: pending.key,
    uri: identityUri('node', response.node.id),
  });
  const doc: AgentDocument = {
    ...parseCredential({
      v: 1,
      url: response.url,
      ca: response.ca,
      cert: response.certificate,
      key: pending.key,
    }),
    nodeId: response.node.id,
    nodeName: response.node.name,
  };
  await writeFileDurable(agentFile(stateDir), JSON.stringify(doc), 0o600, hooks);
  await fs.rm(pendingFile(stateDir), { force: true });
  return doc;
}

/** `agent install-cert`: reads an identity response from stdin text. */
export async function installCertFromText(stateDir: string, text: string): Promise<AgentDocument> {
  return installIdentity(stateDir, JSON.parse(text) as IdentityResponse);
}

export function describeMissingIdentity(): string {
  return NO_AGENT_IDENTITY;
}

export function certificateWindow(certPem: string): { notBefore: number; notAfter: number } {
  const x = new crypto.X509Certificate(certPem);
  return { notBefore: Date.parse(x.validFrom), notAfter: Date.parse(x.validTo) };
}

/** When to renew: two thirds of the lifetime plus up to ten percent random jitter, so a fleet does not sign together. */
export function renewalTime(certPem: string, random = Math.random()): number {
  const { notBefore, notAfter } = certificateWindow(certPem);
  const life = notAfter - notBefore;
  return notBefore + (life * 2) / 3 + random * life * 0.1;
}

/** Sends a CSR for the existing key, validates the result, saves it durably and returns the new document. */
export async function renewCertificate(
  stateDir: string,
  doc: AgentDocument,
  post: (csr: string) => Promise<{ certificate: string }>,
  hooks: PersistHooks = {},
): Promise<AgentDocument> {
  const { certificate } = await post(await createCsr(doc.key));
  validateInstalledCertificate({
    cert: certificate,
    ca: doc.ca,
    keyPem: doc.key,
    uri: identityUri('node', doc.nodeId),
  });
  const next: AgentDocument = { ...doc, cert: certificate };
  await writeFileDurable(agentFile(stateDir), JSON.stringify(next), 0o600, hooks);
  return next;
}
